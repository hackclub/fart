// Reads a STEP, IGES or BREP file with the browser reader's own importer (occt/wasm) and writes what
// occt-import-js would have returned: every mesh's positions, normals and indices, then a JSON description of
// them and its length.
#include "importer-brep.hpp"
#include "importer-iges.hpp"
#include "importer-step.hpp"

#include <BRep_Tool.hxx>
#include <Poly_Triangulation.hxx>
#include <TopLoc_Location.hxx>
#include <TopoDS_Face.hxx>

#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <fstream>
#include <memory>
#include <string>
#include <unistd.h>
#include <vector>

static void say(const char* message) {
  std::printf("%s\n", message);
  std::fflush(stdout);
}

static std::string quoted(const std::string& text) {
  std::string out = "\"";
  for (const unsigned char c : text) {
    if (c == '"' || c == '\\') {
      out += '\\';
      out += char(c);
    } else if (c < 0x20) {
      char escaped[8];
      std::snprintf(escaped, sizeof escaped, "\\u%04x", c);
      out += escaped;
    } else {
      out += char(c);
    }
  }
  return out + '"';
}

static std::string number(double value) {
  char text[32];
  std::snprintf(text, sizeof text, "%.9g", value);
  return text;
}

static std::string listed(const Color& color) {
  return "[" + number(color.r) + "," + number(color.g) + "," + number(color.b) + "]";
}

static std::string listed(const std::vector<int>& values) {
  std::string out;
  for (const int value : values) out += (out.empty() ? "" : ",") + std::to_string(value);
  return "[" + out + "]";
}

static std::string listed(const NodeItem& node) {
  std::string children;
  for (const NodeItem& child : node.children) children += (children.empty() ? "" : ",") + listed(child);
  return "{\"name\":" + quoted(node.name) + ",\"meshes\":" + listed(node.meshes) + ",\"children\":[" + children + "]}";
}

struct Arrays {
  std::vector<float> position, normal;
  std::vector<std::uint32_t> index;

  void add(const TopoDS_Face& face) {
    TopLoc_Location location;
    const Handle(Poly_Triangulation)& mesh = BRep_Tool::Triangulation(face, location);
    if (mesh.IsNull() || mesh->NbNodes() == 0 || mesh->NbTriangles() == 0) return;
    if (!mesh->HasNormals()) mesh->ComputeNormals();
    const gp_Trsf placement = location.Transformation();
    const bool reversed = face.Orientation() == TopAbs_REVERSED;
    const std::uint32_t offset = position.size() / 3;
    for (int i = 1; i <= mesh->NbNodes(); i++) {
      const gp_Pnt point = mesh->Node(i).Transformed(placement);
      position.insert(position.end(), {float(point.X()), float(point.Y()), float(point.Z())});
      const gp_Dir direction = mesh->Normal(i).Transformed(placement);
      const double side = reversed ? -1 : 1;
      normal.insert(normal.end(),
                    {float(side * direction.X()), float(side * direction.Y()), float(side * direction.Z())});
    }
    for (int i = 1; i <= mesh->NbTriangles(); i++) {
      int a, b, c;
      mesh->Triangle(i).Get(a, b, c);
      if (reversed) std::swap(b, c);
      index.insert(index.end(), {offset + a - 1, offset + b - 1, offset + c - 1});
    }
  }
};

template <typename T> static bool write(const std::vector<T>& values, std::FILE* out) {
  return std::fwrite(values.data(), sizeof(T), values.size(), out) == values.size();
}

// Writes one mesh's arrays and returns their description.
static std::string writeMesh(const Importer& importer, const MeshItem& mesh, std::FILE* out, bool& ok) {
  Arrays arrays;
  std::string faces;
  Importer::EnumerateFaces(mesh, [&](const TopoDS_Face& face) {
    const size_t first = arrays.index.size() / 3;
    arrays.add(face);
    Color color;
    faces += (faces.empty() ? "[" : ",[") + std::to_string(first) + "," +
             std::to_string(long(arrays.index.size() / 3) - 1) + "," +
             (importer.GetFaceColor(face, color) ? listed(color) : "null") + "]";
  });
  ok = ok && write(arrays.position, out) && write(arrays.normal, out) && write(arrays.index, out);
  return "{\"name\":" + quoted(mesh.name) + ",\"color\":" + (mesh.hasColor ? listed(mesh.color) : "null") +
         ",\"position\":" + std::to_string(arrays.position.size()) + ",\"index\":" +
         std::to_string(arrays.index.size()) + ",\"faces\":[" + faces + "]}";
}

static std::unique_ptr<Importer> importerFor(const std::string& format, const ImportParams& params) {
  if (format == "step") return std::make_unique<ImporterStep>(params);
  if (format == "iges") return std::make_unique<ImporterIges>(params);
  if (format == "brep") return std::make_unique<ImporterBrep>(params);
  return nullptr;
}

int main(int argc, char** argv) {
  ImportParams params;
  if (argc == 6) {
    params.linearDeflection = std::atof(argv[2]);
    params.angularDeflection = std::atof(argv[3]);
  }
  const std::unique_ptr<Importer> importer = argc == 6 ? importerFor(argv[1], params) : nullptr;
  if (!importer) {
    std::fprintf(stderr, "usage: step2mesh step|iges|brep <linear deflection> <angular deflection> <in> <out>\n");
    return 2;
  }

  say("Reading the model");
  std::ifstream in(argv[4], std::ios::binary);
  Bytes bytes((std::istreambuf_iterator<char>(in)), {});
  if (!importer->Load(bytes)) {
    std::fprintf(stderr, "OpenCascade could not read this file.\n");
    return 3;
  }

  say("Meshing solids");
  std::FILE* out = std::fopen(argv[5], "wb");
  if (!out) return 4;
  bool ok = true;
  std::string meshes;
  for (const MeshItem& mesh : importer->Meshes()) {
    importer->Tessellate(mesh);
    meshes += (meshes.empty() ? "" : ",") + writeMesh(*importer, mesh, out, ok);
  }
  const std::string json = "{\"root\":" + listed(importer->Root()) + ",\"meshes\":[" + meshes + "]}";
  const std::uint32_t length = json.size();
  ok = ok && std::fwrite(json.data(), 1, length, out) == length && std::fwrite(&length, sizeof length, 1, out) == 1;
  if (std::fclose(out) != 0 || !ok) {
    std::fprintf(stderr, "The model could not be written.\n");
    return 4;
  }
  say("Done");
  _exit(0);
}
