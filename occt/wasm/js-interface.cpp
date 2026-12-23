#include "importer-brep.hpp"
#include "importer-iges.hpp"
#include "importer-step.hpp"

#include <BRep_Tool.hxx>
#include <Poly_Triangulation.hxx>
#include <TopLoc_Location.hxx>

#include <emscripten/bind.h>
#include <emscripten/em_js.h>

#include <limits>
#include <map>
#include <string>

using emscripten::val;

// Copies whole arrays in and out of wasm memory; going value by value through embind took seconds on large files.
template <typename T>
static val ToTypedArray (const std::vector<T>& values)
{
    return val (emscripten::typed_memory_view (values.size (), values.data ())).call<val> ("slice");
}

static Bytes ToBytes (const val& buffer)
{
    Bytes bytes (buffer["length"].as<size_t> ());
    val (emscripten::typed_memory_view (bytes.size (), bytes.data ())).call<void> ("set", buffer);
    return bytes;
}

static val ToArray (const Color& color)
{
    val array = val::array ();
    array.set (0, color.r);
    array.set (1, color.g);
    array.set (2, color.b);
    return array;
}

EM_JS (emscripten::EM_VAL, ToBrepFaces, (const int32_t* ranges, const double* colors, int count), {
    const faces = new Array (count);
    for (let i = 0; i < count; i++) {
        const range = (ranges >>> 2) + i * 2;
        const color = (colors >>> 3) + i * 3;
        faces[i] = {
            first: HEAP32[range],
            last: HEAP32[range + 1],
            color: HEAPF64[color] >= 0 ? [HEAPF64[color], HEAPF64[color + 1], HEAPF64[color + 2]] : null,
        };
    }
    return Emval.toHandle (faces);
});

struct MeshArrays
{
    std::vector<float> positions;
    std::vector<float> normals;
    std::vector<uint32_t> indices;
    std::vector<int32_t> ranges;
    std::vector<double> colors;

    void AddFace (const TopoDS_Face& face)
    {
        const int firstTriangle = (int) (indices.size () / 3);
        TopLoc_Location location;
        const Handle (Poly_Triangulation)& mesh = BRep_Tool::Triangulation (face, location);
        if (!mesh.IsNull () && mesh->NbNodes () > 0 && mesh->NbTriangles () > 0) {
            AddTriangles (*mesh, location.Transformation (), face.Orientation () == TopAbs_REVERSED);
        }
        ranges.push_back (firstTriangle);
        ranges.push_back ((int) (indices.size () / 3) - 1);
    }

private:
    void AddTriangles (Poly_Triangulation& mesh, const gp_Trsf& placement, bool isReversed)
    {
        if (!mesh.HasNormals ()) {
            mesh.ComputeNormals ();
        }
        const uint32_t offset = (uint32_t) (positions.size () / 3);
        const int nodes = mesh.NbNodes ();
        positions.reserve (positions.size () + nodes * 3);
        normals.reserve (normals.size () + nodes * 3);
        for (int i = 1; i <= nodes; i++) {
            gp_Pnt point = mesh.Node (i);
            point.Transform (placement);
            positions.push_back ((float) point.X ());
            positions.push_back ((float) point.Y ());
            positions.push_back ((float) point.Z ());
        }
        const double side = isReversed ? -1 : 1;
        for (int i = 1; i <= nodes; i++) {
            gp_Dir normal = mesh.Normal (i);
            normal.Transform (placement);
            normals.push_back ((float) (side * normal.X ()));
            normals.push_back ((float) (side * normal.Y ()));
            normals.push_back ((float) (side * normal.Z ()));
        }
        indices.reserve (indices.size () + mesh.NbTriangles () * 3);
        for (int i = 1; i <= mesh.NbTriangles (); i++) {
            int a, b, c;
            mesh.Triangle (i).Get (a, b, c);
            indices.push_back (offset + a - 1);
            indices.push_back (offset + (isReversed ? c : b) - 1);
            indices.push_back (offset + (isReversed ? b : c) - 1);
        }
    }
};

static val WriteArray (const val& array)
{
    val object = val::object ();
    object.set ("array", array);
    return object;
}

static val WriteMesh (const Importer& importer, const MeshItem& mesh)
{
    MeshArrays arrays;
    Importer::EnumerateFaces (mesh, [&] (const TopoDS_Face& face) {
        arrays.AddFace (face);
        Color color { -1, -1, -1 };
        importer.GetFaceColor (face, color);
        arrays.colors.insert (arrays.colors.end (), { color.r, color.g, color.b });
    });

    val attributes = val::object ();
    attributes.set ("position", WriteArray (ToTypedArray (arrays.positions)));
    attributes.set ("normal", WriteArray (ToTypedArray (arrays.normals)));
    val object = val::object ();
    object.set ("name", mesh.name);
    object.set ("attributes", attributes);
    object.set ("index", WriteArray (ToTypedArray (arrays.indices)));
    if (mesh.hasColor) {
        object.set ("color", ToArray (mesh.color));
    }
    const int faces = (int) (arrays.ranges.size () / 2);
    object.set ("brep_faces", val::take_ownership (ToBrepFaces (arrays.ranges.data (), arrays.colors.data (), faces)));
    return object;
}

static val WriteNode (const NodeItem& node)
{
    val meshes = val::array (node.meshes);
    val children = val::array ();
    for (size_t i = 0; i < node.children.size (); i++) {
        children.set (i, WriteNode (node.children[i]));
    }
    val object = val::object ();
    object.set ("name", node.name);
    object.set ("meshes", meshes);
    object.set ("children", children);
    return object;
}

static ImportParams ToParams (const val& value)
{
    ImportParams params;
    if (value.isUndefined () || value.isNull ()) {
        return params;
    }
    if (value.hasOwnProperty ("linearUnit")) {
        static const std::map<std::string, UnitsMethods_LengthUnit> units = {
            { "millimeter", UnitsMethods_LengthUnit_Millimeter },
            { "centimeter", UnitsMethods_LengthUnit_Centimeter },
            { "meter", UnitsMethods_LengthUnit_Meter },
            { "inch", UnitsMethods_LengthUnit_Inch },
            { "foot", UnitsMethods_LengthUnit_Foot },
        };
        const auto unit = units.find (value["linearUnit"].as<std::string> ());
        if (unit != units.end ()) {
            params.linearUnit = unit->second;
        }
    }
    if (value.hasOwnProperty ("linearDeflectionType")) {
        params.linearDeflectionType = value["linearDeflectionType"].as<std::string> () == "absolute_value"
            ? ImportParams::LinearDeflectionType::AbsoluteValue
            : ImportParams::LinearDeflectionType::BoundingBoxRatio;
    }
    if (value.hasOwnProperty ("linearDeflection")) {
        params.linearDeflection = value["linearDeflection"].as<double> ();
    }
    if (value.hasOwnProperty ("angularDeflection")) {
        params.angularDeflection = value["angularDeflection"].as<double> ();
    }
    return params;
}

static ImporterPtr MakeImporter (const std::string& format, const ImportParams& params)
{
    if (format == "step") {
        return std::make_unique<ImporterStep> (params);
    }
    if (format == "iges") {
        return std::make_unique<ImporterIges> (params);
    }
    if (format == "brep") {
        return std::make_unique<ImporterBrep> (params);
    }
    return nullptr;
}

static std::map<int, ImporterPtr> openFiles;
static int lastFile = 0;

// Reads a file without tessellating it, for ReadMesh to be called on each of its meshes in turn.
static val OpenFile (const std::string& format, const val& buffer, const val& paramsValue)
{
    val result = val::object ();
    ImporterPtr importer = MakeImporter (format, ToParams (paramsValue));
    Bytes bytes = ToBytes (buffer);
    if (!importer || !importer->Load (bytes)) {
        result.set ("success", false);
        return result;
    }
    val names = val::array ();
    for (const MeshItem& mesh : importer->Meshes ()) {
        names.call<void> ("push", mesh.name);
    }
    result.set ("success", true);
    result.set ("root", WriteNode (importer->Root ()));
    result.set ("names", names);
    result.set ("file", ++lastFile);
    openFiles[lastFile] = std::move (importer);
    return result;
}

// Tessellates one mesh. A linear deflection above 0 replaces the one the file was opened with.
static val ReadMesh (int file, int mesh, double linearDeflection)
{
    const Importer& importer = *openFiles.at (file);
    const MeshItem& item = importer.Meshes ().at (mesh);
    importer.Tessellate (item, linearDeflection);
    return WriteMesh (importer, item);
}

static void CloseFile (int file)
{
    openFiles.erase (file);
}

static val ReadFile (const std::string& format, const val& buffer, const val& params)
{
    val result = OpenFile (format, buffer, params);
    if (!result["success"].as<bool> ()) {
        return result;
    }
    const int file = result["file"].as<int> ();
    val meshes = val::array ();
    for (size_t i = 0; i < openFiles[file]->Meshes ().size (); i++) {
        meshes.set (i, ReadMesh (file, (int) i, 0));
    }
    CloseFile (file);
    result.set ("meshes", meshes);
    return result;
}

static val ReadStepFile (const val& buffer, const val& params)
{
    return ReadFile ("step", buffer, params);
}

static val ReadIgesFile (const val& buffer, const val& params)
{
    return ReadFile ("iges", buffer, params);
}

static val ReadBrepFile (const val& buffer, const val& params)
{
    return ReadFile ("brep", buffer, params);
}

EMSCRIPTEN_BINDINGS (occtimportjs)
{
    emscripten::function ("OpenFile", &OpenFile);
    emscripten::function ("ReadMesh", &ReadMesh);
    emscripten::function ("CloseFile", &CloseFile);
    emscripten::function ("ReadFile", &ReadFile);
    emscripten::function ("ReadStepFile", &ReadStepFile);
    emscripten::function ("ReadIgesFile", &ReadIgesFile);
    emscripten::function ("ReadBrepFile", &ReadBrepFile);
}
