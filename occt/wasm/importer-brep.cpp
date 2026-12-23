#include "importer-brep.hpp"
#include "byte-stream.hpp"

#include <BRepTools.hxx>
#include <BRep_Builder.hxx>

bool ImporterBrep::Load (Bytes& bytes)
{
    TopoDS_Shape shape;
    {
        ByteStream stream (bytes);
        BRep_Builder builder;
        BRepTools::Read (shape, stream, builder);
    }
    Bytes ().swap (bytes);
    if (shape.IsNull ()) {
        return false;
    }
    AddMeshes (shape, AverageSize (shape), root);
    return true;
}
