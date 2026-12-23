#pragma once

#include "importer-xcaf.hpp"

class ImporterIges : public ImporterXcaf
{
public:
    using ImporterXcaf::ImporterXcaf;

protected:
    virtual bool TransferToDocument (Bytes& bytes) override;
};
