#include <metal_stdlib>
using namespace metal;

struct Fragment {
    float4 position [[position]];
    float2 uv;
};

vertex Fragment fullScreen(uint id [[vertex_id]], constant float3x3 &uv [[buffer(0)]]) {
    float2 corners[] = {float2(0,0), float2(2,0), float2(0,2)};
    float2 p = corners[id];
    return {float4(p.x*2-1, 1-p.y*2, 0.99999, 1), (uv * float3(p,1)).xy};
}

fragment float4 feed(Fragment in [[stage_in]], texture2d<float> y [[texture(0)]],
    texture2d<float> cbcr [[texture(1)]], texture2d<float> depth [[texture(2)]],
    texture2d<uint> confidence [[texture(3)]], constant uint &mode [[buffer(0)]]) {
    constexpr sampler s(address::clamp_to_edge, filter::linear);
    float l = y.sample(s,in.uv).r;
    float2 c = cbcr.sample(s,in.uv).rg - 0.5;
    float3 rgb = float3(l+1.402*c.y, l-0.344136*c.x-0.714136*c.y, l+1.772*c.x);
    if (mode == 2) {
        float z = depth.sample(s,in.uv).r;
        float d = saturate(z/5.0);
        float3 nearColor = float3(1,0.50,0.19);
        float3 midColor = float3(0.42,0.91,0.9);
        float3 farColor = float3(0.05,0.10,0.35);
        rgb = z > 0 && isfinite(z) ? mix(mix(nearColor,midColor,saturate(2*d)),farColor,saturate(2*d-1)) : float3(0);
    }
    if (mode == 3) {
        uint2 size = uint2(confidence.get_width(),confidence.get_height());
        uint v = confidence.read(min(uint2(saturate(in.uv)*float2(size)),size-1)).r;
        rgb = (v == 2 ? float3(0.39,0.98,0.80) : v == 1 ? float3(1,0.72,0.26) : float3(1,0.22,0.12)) * (0.42 + 0.58*l);
    }
    return float4(mode == 1 ? rgb*0.73 : rgb,1);
}

vertex float4 surface(uint id [[vertex_id]], device const uchar *ptr [[buffer(0)]],
    constant float4x4 &mvp [[buffer(1)]], constant uint &stride [[buffer(2)]]) {
    const device packed_float3 *p = reinterpret_cast<const device packed_float3 *>(ptr + id*stride);
    return mvp*float4(float3(*p),1);
}

fragment float4 ink() {
    return float4(0.54,0.99,0.89,0.65);
}
