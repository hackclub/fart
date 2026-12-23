#include "importer-xcaf.hpp"
#include "shape-index.hpp"

#include <Quantity_Color.hxx>
#include <TDF_ChildIterator.hxx>
#include <TDF_LabelSequence.hxx>
#include <TDataStd_Name.hxx>
#include <XCAFDoc_DocumentTool.hxx>

ImporterXcaf::ImporterXcaf (const ImportParams& params) :
    Importer (params)
{
}

ImporterXcaf::~ImporterXcaf ()
{
}

bool ImporterXcaf::Load (Bytes& bytes)
{
    document = new TDocStd_Document ("XmlXCAF");
    XCAFDoc_DocumentTool::SetLengthUnit (document, 1.0, params.linearUnit);
    if (!TransferToDocument (bytes)) {
        return false;
    }

    const TDF_Label mainLabel = document->Main ();
    shapeTool = XCAFDoc_DocumentTool::ShapeTool (mainLabel);
    colorTool = XCAFDoc_DocumentTool::ColorTool (mainLabel);
    TDF_LabelSequence free;
    shapeTool->GetFreeShapes (free);
    if (free.IsEmpty ()) {
        return false;
    }

    index = std::make_unique<ShapeIndex> (shapeTool);
    for (TDF_ChildIterator it (shapeTool->Label ()); it.More (); it.Next ()) {
        if (!IsFreeShape (it.Value ())) {
            continue;
        }
        const double size = AverageSize (XCAFDoc_ShapeTool::GetShape (it.Value ()));
        if (size >= 0 || params.linearDeflectionType == ImportParams::LinearDeflectionType::AbsoluteValue) {
            AddNode (it.Value (), size, root);
        }
    }
    return true;
}

void ImporterXcaf::AddNode (const TDF_Label& label, double size, NodeItem& parent)
{
    NodeItem node;
    node.name = GetName (label);
    if (IsMeshNode (label)) {
        AddMeshes (XCAFDoc_ShapeTool::GetShape (label), size, node);
    } else {
        for (TDF_ChildIterator it (label); it.More (); it.Next ()) {
            if (IsFreeShape (it.Value ())) {
                AddNode (it.Value (), size, node);
            }
        }
    }
    parent.children.push_back (std::move (node));
}

void ImporterXcaf::Describe (MeshItem& mesh) const
{
    TDF_Label label;
    if (index->Find (mesh.shape, label)) {
        mesh.name = GetName (label);
        mesh.hasColor = GetColor (label, mesh.color);
    }
}

bool ImporterXcaf::GetFaceColor (const TopoDS_Face& face, Color& color) const
{
    TDF_Label label;
    return index->Find (face, label) && GetColor (label, color);
}

bool ImporterXcaf::IsFreeShape (const TDF_Label& label) const
{
    TopoDS_Shape shape;
    return XCAFDoc_ShapeTool::GetShape (label, shape) && XCAFDoc_ShapeTool::IsFree (label);
}

bool ImporterXcaf::IsMeshNode (const TDF_Label& label) const
{
    bool hasFreeShape = false;
    for (TDF_ChildIterator it (label); it.More (); it.Next ()) {
        if (XCAFDoc_ShapeTool::IsSubShape (it.Value ())) {
            return true;
        }
        hasFreeShape = hasFreeShape || IsFreeShape (it.Value ());
    }
    return !hasFreeShape;
}

std::string ImporterXcaf::GetName (const TDF_Label& label) const
{
    TDF_Label referred;
    if (XCAFDoc_ShapeTool::IsReference (label) && XCAFDoc_ShapeTool::GetReferredShape (label, referred)) {
        return GetName (referred);
    }
    Handle (TDataStd_Name) attribute;
    if (!label.FindAttribute (TDataStd_Name::GetID (), attribute)) {
        return std::string ();
    }
    const TCollection_ExtendedString& text = attribute->Get ();
    std::string name (text.LengthOfCString () + 1, '\0');
    Standard_PCharacter buffer = name.data ();
    text.ToUTF8CString (buffer);
    name.pop_back ();
    return name;
}

bool ImporterXcaf::GetColor (const TDF_Label& label, Color& color) const
{
    Quantity_Color found;
    for (const XCAFDoc_ColorType type : { XCAFDoc_ColorSurf, XCAFDoc_ColorCurv, XCAFDoc_ColorGen }) {
        if (XCAFDoc_ColorTool::GetColor (label, type, found)) {
            color = { found.Red (), found.Green (), found.Blue () };
            return true;
        }
    }
    TDF_Label referred;
    return XCAFDoc_ShapeTool::IsReference (label) && XCAFDoc_ShapeTool::GetReferredShape (label, referred)
        && GetColor (referred, color);
}
