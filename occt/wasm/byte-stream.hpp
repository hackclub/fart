#pragma once

#include "importer.hpp"

#include <istream>

class ByteBuffer : public std::streambuf
{
public:
    explicit ByteBuffer (Bytes& bytes)
    {
        char* data = reinterpret_cast<char*> (bytes.data ());
        setg (data, data, data + bytes.size ());
    }
};

class ByteStream : private ByteBuffer, public std::istream
{
public:
    explicit ByteStream (Bytes& bytes) :
        ByteBuffer (bytes),
        std::istream (static_cast<ByteBuffer*> (this))
    {
    }
};
