#pragma once

#include <TopoDS_Face.hxx>
#include <TopoDS_Shape.hxx>
#include <UnitsMethods_LengthUnit.hxx>

#include <cstdint>
#include <functional>
#include <memory>
#include <string>
#include <vector>

struct Color
{
    double r = 0;
    double g = 0;
    double b = 0;
};

struct ImportParams
{
    enum class LinearDeflectionType
    {
        BoundingBoxRatio,
        AbsoluteValue
    };

    UnitsMethods_LengthUnit linearUnit = UnitsMethods_LengthUnit_Millimeter;
    LinearDeflectionType linearDeflectionType = LinearDeflectionType::BoundingBoxRatio;
    double linearDeflection = 0.001;
    double angularDeflection = 0.5;
};

struct MeshItem
{
    TopoDS_Shape shape;
    bool looseFaces = false;
    double size = 0;
    std::string name;
    bool hasColor = false;
    Color color;
};

struct NodeItem
{
    std::string name;
    std::vector<int> meshes;
    std::vector<NodeItem> children;
};

using Bytes = std::vector<std::uint8_t>;
using FaceVisitor = std::function<void (const TopoDS_Face&)>;

class Importer
{
public:
    explicit Importer (const ImportParams& params);
    virtual ~Importer ();

    // Reads the file and lists its nodes and meshes. Frees the bytes as soon as they have been parsed.
    virtual bool Load (Bytes& bytes) = 0;
    virtual bool GetFaceColor (const TopoDS_Face& face, Color& color) const;

    // Tessellates one mesh; a deflection of 0 takes the one in the import parameters.
    void Tessellate (const MeshItem& mesh, double linearDeflection = 0) const;
    static void EnumerateFaces (const MeshItem& mesh, const FaceVisitor& onFace);

    const NodeItem& Root () const { return root; }
    const std::vector<MeshItem>& Meshes () const { return meshes; }

protected:
    // Adds the solids of a shape, then the shells outside any solid, then the faces outside any shell as one mesh.
    void AddMeshes (const TopoDS_Shape& shape, double size, NodeItem& node);
    virtual void Describe (MeshItem& mesh) const;

    ImportParams params;
    NodeItem root;
    std::vector<MeshItem> meshes;
};

using ImporterPtr = std::unique_ptr<Importer>;

// The average side of a shape's bounding box, or a negative number when it has none.
double AverageSize (const TopoDS_Shape& shape);
