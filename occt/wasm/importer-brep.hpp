#pragma once

#include "importer.hpp"

class ImporterBrep : public Importer
{
public:
    using Importer::Importer;

    virtual bool Load (Bytes& bytes) override;
};
