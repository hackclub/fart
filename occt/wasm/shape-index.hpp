#pragma once

#include <NCollection_DataMap.hxx>
#include <TDF_Label.hxx>
#include <TopTools_ShapeMapHasher.hxx>
#include <TopoDS_Shape.hxx>
#include <XCAFDoc_ShapeTool.hxx>

// Finds the label that XCAFDoc_ShapeTool::Search finds for a solid, shell or face, without its walk over every
// product and component in the document for each one, which took a third of the time on assemblies.
class ShapeIndex
{
public:
    explicit ShapeIndex (const Handle (XCAFDoc_ShapeTool)& shapeTool);

    bool Find (const TopoDS_Shape& shape, TDF_Label& label) const;

private:
    using LabelMap = NCollection_DataMap<TopoDS_Shape, TDF_Label, TopTools_ShapeMapHasher>;

    void AddSubShapes (const TopoDS_Shape& shape, const TDF_Label& owner);

    LabelMap products;
    LabelMap components;
    LabelMap owners;
    LabelMap subShapes;
};
