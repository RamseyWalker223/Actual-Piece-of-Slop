#include <GLFW/glfw3.h>

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstdlib>
#include <iostream>

namespace {

constexpr double kPi = 3.14159265358979323846;
constexpr double kEyeHeight = 1.72;
constexpr double kWalkSpeed = 7.0;
constexpr double kJumpSpeed = 7.5;
constexpr double kGravity = 20.0;
constexpr double kMouseSensitivity = 0.09;

struct Vec3 {
    double x = 0.0;
    double y = 0.0;
    double z = 0.0;

    Vec3 operator+(const Vec3& rhs) const { return {x + rhs.x, y + rhs.y, z + rhs.z}; }
    Vec3 operator-(const Vec3& rhs) const { return {x - rhs.x, y - rhs.y, z - rhs.z}; }
    Vec3 operator*(double scalar) const { return {x * scalar, y * scalar, z * scalar}; }
    Vec3& operator+=(const Vec3& rhs) {
        x += rhs.x;
        y += rhs.y;
        z += rhs.z;
        return *this;
    }
};

double dot(const Vec3& a, const Vec3& b) {
    return a.x * b.x + a.y * b.y + a.z * b.z;
}

Vec3 cross(const Vec3& a, const Vec3& b) {
    return {
        a.y * b.z - a.z * b.y,
        a.z * b.x - a.x * b.z,
        a.x * b.y - a.y * b.x,
    };
}

Vec3 normalized(const Vec3& value) {
    const double length = std::sqrt(dot(value, value));
    return length > 0.000001 ? value * (1.0 / length) : Vec3{};
}

struct Game {
    GLFWwindow* window = nullptr;
    Vec3 position{0.0, kEyeHeight, 0.0};
    double verticalSpeed = 0.0;
    double yaw = -90.0;
    double pitch = -8.0;
    double previousMouseX = 0.0;
    double previousMouseY = 0.0;
    bool firstMouseSample = true;
    bool jumpWasDown = false;
    int framebufferWidth = 1280;
    int framebufferHeight = 720;
};

Game* gameFrom(GLFWwindow* window) {
    return static_cast<Game*>(glfwGetWindowUserPointer(window));
}

void onFramebufferSize(GLFWwindow* window, int width, int height) {
    Game* game = gameFrom(window);
    game->framebufferWidth = std::max(width, 1);
    game->framebufferHeight = std::max(height, 1);
    glViewport(0, 0, game->framebufferWidth, game->framebufferHeight);
}

void onMouseMove(GLFWwindow* window, double x, double y) {
    Game* game = gameFrom(window);
    if (game->firstMouseSample) {
        game->previousMouseX = x;
        game->previousMouseY = y;
        game->firstMouseSample = false;
        return;
    }

    const double xOffset = x - game->previousMouseX;
    const double yOffset = game->previousMouseY - y;
    game->previousMouseX = x;
    game->previousMouseY = y;

    game->yaw += xOffset * kMouseSensitivity;
    game->pitch = std::clamp(game->pitch + yOffset * kMouseSensitivity, -89.0, 89.0);
}

void onKey(GLFWwindow* window, int key, int, int action, int) {
    if (key == GLFW_KEY_ESCAPE && action == GLFW_PRESS) {
        glfwSetWindowShouldClose(window, GLFW_TRUE);
    }
}

Vec3 lookDirection(const Game& game) {
    const double yawRadians = game.yaw * kPi / 180.0;
    const double pitchRadians = game.pitch * kPi / 180.0;
    return normalized({
        std::cos(yawRadians) * std::cos(pitchRadians),
        std::sin(pitchRadians),
        std::sin(yawRadians) * std::cos(pitchRadians),
    });
}

void update(Game& game, double deltaTime) {
    const double yawRadians = game.yaw * kPi / 180.0;
    const Vec3 forward{std::cos(yawRadians), 0.0, std::sin(yawRadians)};
    const Vec3 right{-forward.z, 0.0, forward.x};
    Vec3 movement;

    if (glfwGetKey(game.window, GLFW_KEY_W) == GLFW_PRESS) movement += forward;
    if (glfwGetKey(game.window, GLFW_KEY_S) == GLFW_PRESS) movement += forward * -1.0;
    if (glfwGetKey(game.window, GLFW_KEY_D) == GLFW_PRESS) movement += right;
    if (glfwGetKey(game.window, GLFW_KEY_A) == GLFW_PRESS) movement += right * -1.0;

    if (dot(movement, movement) > 0.0) {
        game.position += normalized(movement) * (kWalkSpeed * deltaTime);
    }

    const bool jumpIsDown = glfwGetKey(game.window, GLFW_KEY_SPACE) == GLFW_PRESS;
    const bool onGround = game.position.y <= kEyeHeight + 0.0001;
    if (jumpIsDown && !game.jumpWasDown && onGround) {
        game.verticalSpeed = kJumpSpeed;
    }
    game.jumpWasDown = jumpIsDown;

    game.verticalSpeed -= kGravity * deltaTime;
    game.position.y += game.verticalSpeed * deltaTime;
    if (game.position.y < kEyeHeight) {
        game.position.y = kEyeHeight;
        game.verticalSpeed = 0.0;
    }
}

void setPerspective(double fovYDegrees, double aspect, double nearPlane, double farPlane) {
    const double top = nearPlane * std::tan(fovYDegrees * kPi / 360.0);
    const double right = top * aspect;
    glFrustum(-right, right, -top, top, nearPlane, farPlane);
}

void applyCamera(const Game& game) {
    const Vec3 forward = lookDirection(game);
    const Vec3 side = normalized(cross(forward, {0.0, 1.0, 0.0}));
    const Vec3 up = cross(side, forward);
    const Vec3& eye = game.position;

    const double view[16] = {
        side.x, up.x, -forward.x, 0.0,
        side.y, up.y, -forward.y, 0.0,
        side.z, up.z, -forward.z, 0.0,
        -dot(side, eye), -dot(up, eye), dot(forward, eye), 1.0,
    };
    glMultMatrixd(view);
}

std::uint32_t hashCell(int x, int z) {
    std::uint32_t value = static_cast<std::uint32_t>(x) * 0x8da6b343U;
    value ^= static_cast<std::uint32_t>(z) * 0xd8163841U;
    value ^= value >> 13U;
    value *= 0x85ebca6bU;
    return value ^ (value >> 16U);
}

float random01(std::uint32_t value) {
    return static_cast<float>(value & 0xffffU) / 65535.0F;
}

void drawGrassPlane(const Game& game) {
    constexpr int radius = 28;
    constexpr double tileSize = 4.0;
    const int centerX = static_cast<int>(std::floor(game.position.x / tileSize));
    const int centerZ = static_cast<int>(std::floor(game.position.z / tileSize));

    glBegin(GL_QUADS);
    for (int z = centerZ - radius; z <= centerZ + radius; ++z) {
        for (int x = centerX - radius; x <= centerX + radius; ++x) {
            const float variation = random01(hashCell(x, z));
            glColor3f(0.08F + variation * 0.025F, 0.36F + variation * 0.08F,
                      0.065F + variation * 0.02F);
            const double left = x * tileSize;
            const double back = z * tileSize;
            glVertex3d(left, 0.0, back);
            glVertex3d(left + tileSize, 0.0, back);
            glVertex3d(left + tileSize, 0.0, back + tileSize);
            glVertex3d(left, 0.0, back + tileSize);
        }
    }
    glEnd();

    // Nearby blades make the ground read as grass without needing texture files.
    glLineWidth(1.0F);
    glBegin(GL_LINES);
    constexpr int bladeRadius = 12;
    constexpr double patchSize = 2.0;
    const int patchX = static_cast<int>(std::floor(game.position.x / patchSize));
    const int patchZ = static_cast<int>(std::floor(game.position.z / patchSize));
    for (int z = patchZ - bladeRadius; z <= patchZ + bladeRadius; ++z) {
        for (int x = patchX - bladeRadius; x <= patchX + bladeRadius; ++x) {
            std::uint32_t seed = hashCell(x, z);
            for (int blade = 0; blade < 3; ++blade) {
                seed = seed * 1664525U + 1013904223U;
                const double px = (x + random01(seed)) * patchSize;
                seed = seed * 1664525U + 1013904223U;
                const double pz = (z + random01(seed)) * patchSize;
                seed = seed * 1664525U + 1013904223U;
                const double height = 0.18 + random01(seed) * 0.22;
                glColor3f(0.10F, 0.43F + static_cast<float>(height) * 0.25F, 0.06F);
                glVertex3d(px, 0.01, pz);
                glVertex3d(px + 0.035, height, pz + 0.02);
            }
        }
    }
    glEnd();
}

void drawCrosshair(const Game& game) {
    glDisable(GL_DEPTH_TEST);
    glDisable(GL_FOG);
    glMatrixMode(GL_PROJECTION);
    glLoadIdentity();
    const double aspect = static_cast<double>(game.framebufferWidth) / game.framebufferHeight;
    glOrtho(-aspect, aspect, -1.0, 1.0, -1.0, 1.0);
    glMatrixMode(GL_MODELVIEW);
    glLoadIdentity();

    glColor3f(1.0F, 1.0F, 1.0F);
    glLineWidth(2.0F);
    glBegin(GL_LINES);
    glVertex2d(-0.012, 0.0);
    glVertex2d(0.012, 0.0);
    glVertex2d(0.0, -0.021);
    glVertex2d(0.0, 0.021);
    glEnd();

    glEnable(GL_FOG);
    glEnable(GL_DEPTH_TEST);
}

void render(const Game& game) {
    glClear(GL_COLOR_BUFFER_BIT | GL_DEPTH_BUFFER_BIT);
    glMatrixMode(GL_PROJECTION);
    glLoadIdentity();
    const double aspect = static_cast<double>(game.framebufferWidth) / game.framebufferHeight;
    setPerspective(72.0, aspect, 0.08, 180.0);
    glMatrixMode(GL_MODELVIEW);
    glLoadIdentity();
    applyCamera(game);

    drawGrassPlane(game);
    drawCrosshair(game);
}

bool initialize(Game& game) {
    if (glfwInit() != GLFW_TRUE) {
        std::cerr << "Could not initialize GLFW.\n";
        return false;
    }

    glfwWindowHint(GLFW_SAMPLES, 4);
    game.window = glfwCreateWindow(1280, 720, "Endless Grasslands", nullptr, nullptr);
    if (!game.window) {
        std::cerr << "Could not create an OpenGL window.\n";
        glfwTerminate();
        return false;
    }

    glfwSetWindowUserPointer(game.window, &game);
    glfwSetFramebufferSizeCallback(game.window, onFramebufferSize);
    glfwSetCursorPosCallback(game.window, onMouseMove);
    glfwSetKeyCallback(game.window, onKey);
    glfwSetInputMode(game.window, GLFW_CURSOR, GLFW_CURSOR_DISABLED);
    if (glfwRawMouseMotionSupported()) {
        glfwSetInputMode(game.window, GLFW_RAW_MOUSE_MOTION, GLFW_TRUE);
    }

    glfwMakeContextCurrent(game.window);
    glfwSwapInterval(1);
    glfwGetFramebufferSize(game.window, &game.framebufferWidth, &game.framebufferHeight);
    glViewport(0, 0, game.framebufferWidth, game.framebufferHeight);

    glEnable(GL_DEPTH_TEST);
    glEnable(GL_MULTISAMPLE);
    glDisable(GL_CULL_FACE);
    glClearColor(0.45F, 0.72F, 0.94F, 1.0F);

    const GLfloat fogColor[] = {0.45F, 0.72F, 0.94F, 1.0F};
    glEnable(GL_FOG);
    glFogi(GL_FOG_MODE, GL_LINEAR);
    glFogfv(GL_FOG_COLOR, fogColor);
    glFogf(GL_FOG_START, 55.0F);
    glFogf(GL_FOG_END, 110.0F);
    glHint(GL_FOG_HINT, GL_NICEST);
    return true;
}

}  // namespace

int main() {
    Game game;
    if (!initialize(game)) return EXIT_FAILURE;

    double previousTime = glfwGetTime();
    while (!glfwWindowShouldClose(game.window)) {
        const double now = glfwGetTime();
        const double deltaTime = std::min(now - previousTime, 0.05);
        previousTime = now;

        glfwPollEvents();
        update(game, deltaTime);
        render(game);
        glfwSwapBuffers(game.window);
    }

    glfwDestroyWindow(game.window);
    glfwTerminate();
    return EXIT_SUCCESS;
}
