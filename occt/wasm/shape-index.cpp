#include "shape-index.hpp"

#include <TDF_ChildIterator.hxx>
#include <TDF_LabelSequence.hxx>
#include <TNaming_NamedShape.hxx>
#include <TNaming_Tool.hxx>
#include <TopoDS_Iterator.hxx>

ShapeIndex::ShapeIndex (const Handle (XCAFDoc_ShapeTool)& shapeTool)
{
    for (TDF_ChildIterator it (shapeTool->Label ()); it.More (); it.Next ()) {
        const TDF_Label label = it.Value ();
        Handle (TNaming_NamedShape) named;
        if (label.FindAttribute (TNaming_NamedShape::GetID (), named)) {
            const TopoDS_Shape shape = TNaming_Tool::GetShape (named);
            if (!shape.IsNull () && !products.IsBound (shape)) {
                products.Bind (shape, label);
            }
        }
        if (XCAFDoc_ShapeTool::IsAssembly (label)) {
            TDF_LabelSequence parts;
            XCAFDoc_ShapeTool::GetComponents (label, parts);
            for (const TDF_Label& part : parts) {
                const TopoDS_Shape shape = XCAFDoc_ShapeTool::GetShape (part);
                if (!shape.IsNull () && !components.IsBound (shape)) {
                    components.Bind (shape, part);
                }
            }
        } else if (XCAFDoc_ShapeTool::IsSimpleShape (label)) {
            for (TopoDS_Iterator child (XCAFDoc_ShapeTool::GetShape (label)); child.More (); child.Next ()) {
                AddSubShapes (child.Value (), label);
            }
            for (TDF_ChildIterator sub (label); sub.More (); sub.Next ()) {
                if (!sub.Value ().FindAttribute (TNaming_NamedShape::GetID (), named)) {
                    continue;
                }
                const TopoDS_Shape shape = TNaming_Tool::GetShape (named);
                if (!shape.IsNull () && owners.IsBound (shape) && owners.Find (shape) == label && !subShapes.IsBound (shape)) {
                    subShapes.Bind (shape, sub.Value ());
                }
            }
        }
    }
}

void ShapeIndex::AddSubShapes (const TopoDS_Shape& shape, const TDF_Label& owner)
{
    if (!owners.IsBound (shape)) {
        owners.Bind (shape, owner);
    }
    if (shape.ShapeType () >= TopAbs_FACE) {
        return;
    }
    for (TopoDS_Iterator it (shape); it.More (); it.Next ()) {
        AddSubShapes (it.Value (), owner);
    }
}

bool ShapeIndex::Find (const TopoDS_Shape& shape, TDF_Label& label) const
{
    if (!shape.Location ().IsIdentity () && (products.Find (shape, label) || components.Find (shape, label))) {
        return true;
    }
    return products.Find (shape.Located (TopLoc_Location ()), label) || subShapes.Find (shape, label);
}
