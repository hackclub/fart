#include "importer-step.hpp"
#include "byte-stream.hpp"

#include <Interface_Static.hxx>
#include <STEPCAFControl_Reader.hxx>

bool ImporterStep::TransferToDocument (Bytes& bytes)
{
    STEPCAFControl_Reader reader;
    reader.SetColorMode (true);
    reader.SetNameMode (true);
    reader.SetMetaMode (false);
    // Works out which edges are smooth, which tessellation has no use for.
    Interface_Static::SetRVal ("read.encoderegularity.angle", 0.0);
    {
        ByteStream stream (bytes);
        if (reader.ChangeReader ().ReadStream ("stp", stream) != IFSelect_RetDone) {
            return false;
        }
    }
    Bytes ().swap (bytes);
    return reader.Transfer (document);
}
