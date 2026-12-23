# Included by occt/build.sh. Next to no reading time is spent in these toolkits, so they are built for size.
function(build_for_size)
  foreach(toolkit TKDESTEP TKDEIGES TKDE TKXCAF TKVCAF TKV3d TKService TKHLR TKCAF TKLCAF TKCDF TKBool TKBO TKPrim)
    if(TARGET ${toolkit})
      target_compile_options(${toolkit} PRIVATE -Oz)
    endif()
  endforeach()
endfunction()

cmake_language(DEFER DIRECTORY ${CMAKE_SOURCE_DIR} CALL build_for_size)
