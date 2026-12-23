#include "importer.hpp"

#include <BRepBndLib.hxx>
#include <BRepMesh_IncrementalMesh.hxx>
#include <BRepTools.hxx>
#include <Bnd_Box.hxx>
#include <Precision.hxx>
#include <TopExp_Explorer.hxx>
#include <TopoDS.hxx>
#include <UnitsMethods.hxx>

double AverageSize (const TopoDS_Shape& shape)
{
    Bnd_Box box;
    BRepBndLib::Add (shape, box, false);
    if (box.IsVoid ()) {
        return -1;
    }
    Standard_Real xMin, yMin, zMin, xMax, yMax, zMax;
    box.Get (xMin, yMin, zMin, xMax, yMax, zMax);
    return ((xMax - xMin) + (yMax - yMin) + (zMax - zMin)) / 3.0;
}

Importer::Importer (const ImportParams& params) :
    params (params)
{
}

Importer::~Importer ()
{
}

bool Importer::GetFaceColor (const TopoDS_Face&, Color&) const
{
    return false;
}

void Importer::Describe (MeshItem&) const
{
}

void Importer::Tessellate (const MeshItem& mesh, double linearDeflection) const
{
    double deflection = linearDeflection > 0 ? linearDeflection : params.linearDeflection;
    if (params.linearDeflectionType == ImportParams::LinearDeflectionType::BoundingBoxRatio) {
        deflection *= mesh.size;
        if (deflection < Precision::Confusion ()) {
            deflection = UnitsMethods::GetLengthUnitScale (UnitsMethods_LengthUnit_Millimeter, params.linearUnit);
        }
    }
    if (linearDeflection > 0) {
        BRepTools::Clean (mesh.shape);
    }
    BRepMesh_IncrementalMesh mesher (mesh.shape, deflection, Standard_False, params.angularDeflection);
}

void Importer::EnumerateFaces (const MeshItem& mesh, const FaceVisitor& onFace)
{
    TopExp_Explorer ex (mesh.shape, TopAbs_FACE, mesh.looseFaces ? TopAbs_SHELL : TopAbs_SHAPE);
    for (; ex.More (); ex.Next ()) {
        onFace (TopoDS::Face (ex.Current ()));
    }
}

void Importer::AddMeshes (const TopoDS_Shape& shape, double size, NodeItem& node)
{
    const auto add = [&] (const TopoDS_Shape& part, bool looseFaces) {
        MeshItem mesh;
        mesh.shape = part;
        mesh.looseFaces = looseFaces;
        mesh.size = size;
        if (!looseFaces) {
            Describe (mesh);
        }
        node.meshes.push_back ((int) meshes.size ());
        meshes.push_back (std::move (mesh));
    };
    for (TopExp_Explorer ex (shape, TopAbs_SOLID); ex.More (); ex.Next ()) {
        add (ex.Current (), false);
    }
    for (TopExp_Explorer ex (shape, TopAbs_SHELL, TopAbs_SOLID); ex.More (); ex.Next ()) {
        add (ex.Current (), false);
    }
    if (TopExp_Explorer (shape, TopAbs_FACE, TopAbs_SHELL).More ()) {
        add (shape, true);
    }
}
