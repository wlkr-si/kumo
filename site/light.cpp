#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <thread>
#include <vector>

struct V { float x, y, z; };
static V operator+(V a, V b) { return {a.x + b.x, a.y + b.y, a.z + b.z}; }
static V operator*(V a, float s) { return {a.x * s, a.y * s, a.z * s}; }
static float dot(V a, V b) { return a.x * b.x + a.y * b.y + a.z * b.z; }
static V unit(V a) { return a * (1 / std::sqrt(dot(a, a))); }

struct Box { float lo[3], hi[3]; };
static std::vector<Box> boxes;
static const int SUNS = 4;
static const float ALBEDO = 0.82f;

struct Random {
  uint64_t s;
  float next() { s ^= s << 13; s ^= s >> 7; s ^= s << 17; return (s >> 40) * (1.0f / 16777216.0f); }
};

static float cast(V o, V d, int &id) {
  float ix = 1 / d.x, iy = 1 / d.y, iz = 1 / d.z, best = 1e9f;
  id = -1;
  for (int i = 0; i < (int)boxes.size(); i++) {
    const Box &b = boxes[i];
    float ax = (b.lo[0] - o.x) * ix, bx = (b.hi[0] - o.x) * ix, ay = (b.lo[1] - o.y) * iy, by = (b.hi[1] - o.y) * iy, az = (b.lo[2] - o.z) * iz, bz = (b.hi[2] - o.z) * iz;
    float near = std::max(std::max(std::min(ax, bx), std::min(ay, by)), std::min(az, bz));
    float far = std::min(std::min(std::max(ax, bx), std::max(ay, by)), std::max(az, bz));
    if (near < far && near > 1e-4f && near < best) { best = near; id = i; }
  }
  return best;
}

static int face(V p, int i) {
  const Box &b = boxes[i];
  float d[6] = {std::fabs(p.x - b.hi[0]), std::fabs(p.x - b.lo[0]), std::fabs(p.y - b.hi[1]), std::fabs(p.y - b.lo[1]), std::fabs(p.z - b.hi[2]), std::fabs(p.z - b.lo[2])};
  return int(std::min_element(d, d + 6) - d);
}
static const V NORMAL[6] = {{1, 0, 0}, {-1, 0, 0}, {0, 1, 0}, {0, -1, 0}, {0, 0, 1}, {0, 0, -1}};

static V sun(float t) {
  V a{1.55f, -0.30f, -2.05f}, b{2.35f, -0.86f, -1.62f}, c{2.45f, -1.75f, -0.55f};
  return unit(a * ((1 - t) * (1 - t)) + (b * 2 + (a + c) * -0.5f) * (2 * t * (1 - t)) + c * (t * t));
}

static bool window(V p, V d) {
  if (d.x >= 0 || p.x < -2.34f) return false;
  float s = (-2.375f - p.x) / d.x, y = p.y + d.y * s, z = p.z + d.z * s;
  return y > 0.78f && y < 2.17f && z > -0.58f && z < 1.14f;
}

static V scatter(V n, Random &r) {
  float a = 6.2831853f * r.next(), z = 1 - 2 * r.next(), q = std::sqrt(std::max(0.f, 1 - z * z));
  V d = n + V{q * std::cos(a), q * std::sin(a), z};
  return dot(d, d) < 1e-8f ? n : unit(d);
}

static void gather(V p, V n, Random &r, float *out) {
  float left = 1;
  V o = p + n * 1e-3f;
  for (int bounce = 0; bounce < 5; bounce++) {
    V d = scatter(n, r);
    int id;
    float t = cast(o, d, id);
    if (id < 0) { out[0] += left * (window(o, d) ? 3.2f : 0.62f + 0.5f * std::max(0.f, d.y) + 0.25f * std::max(0.f, d.z)); return; }
    V q = o + d * t;
    n = NORMAL[face(q, id)];
    o = q + n * 1e-3f;
    left *= ALBEDO;
    for (int k = 0; k < SUNS; k++) {
      V l = sun(k / 7.f) * -1;
      float c = dot(n, l);
      int hit;
      if (c > 0 && window(o, l) && cast(o, l, hit) > 1e8f) out[1 + k] += left * c;
    }
  }
}

int main(int argc, char **argv) {
  if (argc != 5) { std::fprintf(stderr, "usage: light boxes.txt points.f32 samples out.f32\n"); return 64; }
  FILE *f = std::fopen(argv[1], "r");
  if (!f) return 1;
  Box b;
  while (std::fscanf(f, "%f %f %f %f %f %f", b.lo, b.lo + 1, b.lo + 2, b.hi, b.hi + 1, b.hi + 2) == 6) boxes.push_back(b);
  std::fclose(f);
  f = std::fopen(argv[2], "rb");
  if (!f) return 1;
  std::vector<V> points;
  V v;
  while (std::fread(&v, sizeof v, 1, f) == 1) points.push_back(v);
  std::fclose(f);
  int samples = std::atoi(argv[3]), width = 2 + SUNS, count = std::max(1u, std::thread::hardware_concurrency());
  std::vector<float> out(points.size() * width);
  std::vector<std::thread> workers;
  for (int w = 0; w < count; w++) workers.emplace_back([&, w] {
    for (size_t i = w; i < points.size(); i += count) {
      V p = points[i];
      float best = 1e9f;
      int id = 0;
      for (int j = 0; j < (int)boxes.size(); j++) {
        const Box &q = boxes[j];
        float dx = std::max(std::max(q.lo[0] - p.x, p.x - q.hi[0]), 0.f), dy = std::max(std::max(q.lo[1] - p.y, p.y - q.hi[1]), 0.f), dz = std::max(std::max(q.lo[2] - p.z, p.z - q.hi[2]), 0.f);
        float e = dx * dx + dy * dy + dz * dz;
        if (e == 0) { float in = std::min({p.x - q.lo[0], q.hi[0] - p.x, p.y - q.lo[1], q.hi[1] - p.y, p.z - q.lo[2], q.hi[2] - p.z}); e = in * in * 0.25f; }
        if (e < best) { best = e; id = j; }
      }
      int side = face(p, id);
      Random r{uint64_t(i + 1) * 0x9E3779B97F4A7C15ull};
      r.next();
      float sum[1 + SUNS] = {};
      for (int s = 0; s < samples; s++) gather(p + NORMAL[side] * 0.004f, NORMAL[side], r, sum);
      out[i * width] = side;
      for (int k = 0; k <= SUNS; k++) out[i * width + 1 + k] = sum[k] / samples;
    }
  });
  for (auto &worker : workers) worker.join();
  f = std::fopen(argv[4], "wb");
  if (!f) return 1;
  std::fwrite(out.data(), 4, out.size(), f);
  std::fclose(f);
}
