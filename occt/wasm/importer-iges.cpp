#include "importer-iges.hpp"

#include <IGESCAFControl_Reader.hxx>

#include <cstdio>
#include <fstream>

bool ImporterIges::TransferToDocument (Bytes& bytes)
{
    // IGESCAFControl_Reader::ReadStream is not implemented, so the reader needs a file.
    const char* path = "temp.igs";
    std::ofstream (path, std::ios::binary).write (reinterpret_cast<const char*> (bytes.data ()), bytes.size ());
    Bytes ().swap (bytes);
    IGESCAFControl_Reader reader;
    reader.SetColorMode (true);
    reader.SetNameMode (true);
    const bool read = reader.ReadFile (path) == IFSelect_RetDone;
    std::remove (path);
    return read && reader.Transfer (document);
}
