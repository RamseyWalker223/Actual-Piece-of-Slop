cmake_minimum_required(VERSION 3.20)

project(EndlessGrasslands LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

find_package(OpenGL REQUIRED)
find_package(glfw3 QUIET)

if(NOT TARGET glfw)
    include(FetchContent)
    set(GLFW_BUILD_DOCS OFF CACHE BOOL "" FORCE)
    set(GLFW_BUILD_EXAMPLES OFF CACHE BOOL "" FORCE)
    set(GLFW_BUILD_TESTS OFF CACHE BOOL "" FORCE)
    set(GLFW_INSTALL OFF CACHE BOOL "" FORCE)
    FetchContent_Declare(
        glfw
        GIT_REPOSITORY https://github.com/glfw/glfw.git
        GIT_TAG 3.4
        GIT_SHALLOW TRUE
    )
    FetchContent_MakeAvailable(glfw)
endif()

add_executable(grasslands src/main.cpp)
target_link_libraries(grasslands PRIVATE OpenGL::GL glfw)

if(APPLE)
    target_compile_definitions(grasslands PRIVATE GL_SILENCE_DEPRECATION)
endif()

if(MSVC)
    target_compile_options(grasslands PRIVATE /W4)
else()
    target_compile_options(grasslands PRIVATE -Wall -Wextra -Wpedantic)
endif()
