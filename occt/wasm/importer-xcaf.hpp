#pragma once

#include "importer.hpp"

#include <TDocStd_Document.hxx>
#include <XCAFDoc_ColorTool.hxx>
#include <XCAFDoc_ShapeTool.hxx>

#include <memory>

class ShapeIndex;

class ImporterXcaf : public Importer
{
public:
    explicit ImporterXcaf (const ImportParams& params);
    virtual ~ImporterXcaf ();

    virtual bool Load (Bytes& bytes) override;
    virtual bool GetFaceColor (const TopoDS_Face& face, Color& color) const override;

protected:
    virtual bool TransferToDocument (Bytes& bytes) = 0;
    virtual void Describe (MeshItem& mesh) const override;

    Handle (TDocStd_Document) document;

private:
    void AddNode (const TDF_Label& label, double size, NodeItem& parent);
    bool IsFreeShape (const TDF_Label& label) const;
    bool IsMeshNode (const TDF_Label& label) const;
    std::string GetName (const TDF_Label& label) const;
    bool GetColor (const TDF_Label& label, Color& color) const;

    Handle (XCAFDoc_ShapeTool) shapeTool;
    Handle (XCAFDoc_ColorTool) colorTool;
    std::unique_ptr<ShapeIndex> index;
};
