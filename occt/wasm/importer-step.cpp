#include "importer-step.hpp"
#include "byte-stream.hpp"

#include <STEPCAFControl_Reader.hxx>

bool ImporterStep::TransferToDocument (Bytes& bytes)
{
    STEPCAFControl_Reader reader;
    reader.SetColorMode (true);
    reader.SetNameMode (true);
    {
        ByteStream stream (bytes);
        if (reader.ChangeReader ().ReadStream ("stp", stream) != IFSelect_RetDone) {
            return false;
        }
    }
    Bytes ().swap (bytes);
    return reader.Transfer (document);
}
