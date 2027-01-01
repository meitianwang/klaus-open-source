#include <metal_stdlib>
using namespace metal;

struct QuadOut {
    float4 position [[position]];
    float2 uv;
};

struct HaloUniforms {
    float2 resolution;
    float time;
    float audioLevel;
    float4 primaryColor;
    float4 accentColor;
    float cornerRadius;
    float darkTheme;
    float reducedMotion;
    float phaseCode; // 0=idle, 1=listening, 2=thinking, 3=controlling, 4=paused
    float bars[12];
    float glassBackdrop; // 1.0 = CABackdropLayer glass underneath, 0.0 = opaque fallback
    float submitPulse;   // 0..1 radial ink pulse on command submit
    float headerHeight;  // top header row height in points for orb/waveform alignment
    float _pad0;
};

vertex QuadOut haloVertex(uint vid [[vertex_id]]) {
    constexpr float2 pos[6] = {
        float2(-1.0, -1.0), float2( 1.0, -1.0), float2(-1.0,  1.0),
        float2(-1.0,  1.0), float2( 1.0, -1.0), float2( 1.0,  1.0)
    };
    constexpr float2 uvs[6] = {
        float2(0.0, 1.0), float2(1.0, 1.0), float2(0.0, 0.0),
        float2(0.0, 0.0), float2(1.0, 1.0), float2(1.0, 0.0)
    };
    QuadOut out;
    out.position = float4(pos[vid], 0.0, 1.0);
    out.uv = uvs[vid];
    return out;
}

static inline float sdRoundedRect(float2 p, float2 halfSize, float r) {
    float2 q = abs(p) - halfSize + float2(r);
    return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}

// An animated petal height field on a shallow convex lens. Both the normal
// and the refracted colour come from the same surface in capsule coordinates.
static inline float petalHeight(float2 p, float t) {
    float r = length(p);
    float a = atan2(p.y, p.x + 0.00001);
    float ridge = 0.5 + 0.5 * cos(5.0 * a + 2.8 * r - t);
    return 0.45 * (1.0 - dot(p,p)) + 0.62 * ridge * r * exp(-1.9 * r * r);
}

static inline float3 BlossomSurface(float2 p, float t, float3 tint) {
    float z = petalHeight(p, t);
    float2 slopes = float2(petalHeight(p + float2(.015,0), t) - z,
                           petalHeight(p + float2(0,.015), t) - z) / .015;
    float3 n = normalize(float3(-slopes, 1.0));
    float3 light = normalize(float3(.55 * sin(t), -.72, 1.0));
    float diffuse = saturate(dot(n, light));
    float highlight = pow(saturate(dot(n, normalize(light + float3(0,0,1)))), 18.0);
    return tint * (.25 + .62 * diffuse) + .38 * highlight;
}

// Advect a widening front from the submit point, leaving a fading ink wash.
static inline float SubmittedInk(float2 px, float2 size, float progress) {
    if (progress <= 0.0 || progress >= 1.0) return 0.0;
    float2 p = px - float2(size.x - 34.0, min(70.0, size.y * .5));
    float radius = length(p) + 5.0 * sin(p.y * .12 + progress * 8.0) * sin(p.x * .05);
    float front = length(size) * (1.0 - pow(1.0 - progress, 1.6));
    float width = 8.0 + progress * 45.0;
    float delta = (radius - front) / width;
    return (.62 * exp(-delta * delta) + .28 * (1.0 - smoothstep(-2.0, 0.0, delta)))
        * (1.0 - smoothstep(.25, 1.0, progress));
}

fragment float4 haloFragment(QuadOut in [[stage_in]], constant HaloUniforms &u [[buffer(0)]]) {
    float2 px = in.uv * u.resolution;
    float2 center = u.resolution * 0.5;
    float2 rel = px - center;
    float radius = min(u.cornerRadius, min(center.x, center.y));
    float d = sdRoundedRect(rel, center - float2(1.0), radius);
    if (d > 1.5) discard_fragment();

    float edgeMask = smoothstep(1.5, -1.5, d);
    float rimDist = abs(d + 1.25);
    float animPhase = u.reducedMotion > 0.5 ? 0.0 : u.time * (1.2 + u.audioLevel * 2.2);
    float angle = atan2(rel.y, rel.x);
    float sweep = 0.5 + 0.5 * sin(angle * 2.0 - animPhase);
    float shimmer = mix(0.65, 1.0, sweep);

    // Subtle luminous edge halo along the glass pill perimeter.
    float rimIntensity = u.phaseCode > 0.5 ? (0.34 + 0.42 * u.audioLevel) : 0.14;
    float rim = exp(-rimDist * 0.72) * rimIntensity * shimmer;
    float3 rimColor = mix(u.primaryColor.rgb, u.accentColor.rgb, sweep);

    // Translucent frosted-glass surface sheen (minimal alpha when real CABackdropLayer sits underneath).
    float verticalSheen = smoothstep(0.0, 1.0, 1.0 - in.uv.y);
    float3 baseTint = u.darkTheme > 0.5
        ? mix(float3(0.08, 0.10, 0.14), float3(0.16, 0.20, 0.28), verticalSheen * 0.70)
        : mix(float3(0.95, 0.97, 1.0), float3(1.0, 1.0, 1.0), verticalSheen * 0.85);
    float baseAlpha = u.glassBackdrop > 0.5
        ? (u.darkTheme > 0.5 ? mix(0.04, 0.14, verticalSheen) : mix(0.06, 0.20, verticalSheen))
        : (u.darkTheme > 0.5 ? 0.88 : 0.92);
    float innerBorder = smoothstep(1.6, 0.25, abs(d + 0.8)) * (u.darkTheme > 0.5 ? 0.26 : 0.42);
    float3 borderCol = u.darkTheme > 0.5 ? float3(1.0, 1.0, 1.0) : float3(1.0, 1.0, 1.0);

    // When rendering a compact header orb+waveform strip over CABackdropLayer glass,
    // let the native backdrop/tint layer own the capsule fill and border so there is
    // zero seam and a 4x smaller Metal swapchain.
    bool stripMode = (u.glassBackdrop > 0.5 && u.resolution.x <= 140.0);

    // Anchor orb and 12-band waveform to the top header row so expanded composer stays balanced.
    float headerH = (u.headerHeight > 20.0) ? min(u.headerHeight, u.resolution.y) : u.resolution.y;
    float headerMidY = headerH * 0.5;

    // Left status orb + audio-reactive glow.
    float2 orbCenter = float2(24.0, headerMidY);
    float orbDist = length(px - orbCenter);
    float pulse = u.reducedMotion > 0.5 ? 1.0 : (1.0 + 0.14 * sin(u.time * 4.5) * (0.35 + u.audioLevel));
    float orbRadius = 8.0 * pulse;
    float orbCore = smoothstep(orbRadius + 1.0, orbRadius - 1.5, orbDist);
    float orbHalo = exp(-max(0.0, orbDist - orbRadius) * 0.24) * (0.42 + 0.34 * u.audioLevel);

    float inkWave = u.reducedMotion > .5 ? 0.0 : SubmittedInk(px, u.resolution, u.submitPulse) * edgeMask;

    // Audio waveform bars rendered directly in Metal on the header band.
    float waveAlpha = 0.0;
    float waveLeft = 42.0;
    float waveRight = stripMode ? (u.resolution.x - 8.0) : min(u.resolution.x - 156.0, 106.0);
    if (waveRight > waveLeft + 20.0 && px.y <= headerH + 2.0) {
        float t = (px.x - waveLeft) / (waveRight - waveLeft);
        if (t >= 0.0 && t <= 1.0) {
            float slot = t * 12.0;
            int idx = clamp(int(floor(slot)), 0, 11);
            float localX = fract(slot) - 0.5;
            float barHalfW = 0.22;
            float amp = clamp(u.bars[idx], 0.14, 1.0);
            float barHalfH = mix(2.5, headerMidY * 0.50, amp);
            float dx = abs(localX) - barHalfW;
            float dy = abs(px.y - headerMidY) - barHalfH;
            if (dx <= 0.06 && dy <= 1.0) {
                float aa = smoothstep(0.06, -0.04, dx) * smoothstep(1.0, -0.5, dy);
                waveAlpha = aa * 0.90;
            }
        }
    }

    float3 col = stripMode ? float3(0.0) : mix(baseTint, borderCol, innerBorder);
    float alpha = stripMode ? 0.0 : clamp((baseAlpha + innerBorder * 0.18) * edgeMask, 0.0, 0.96);

    if (!stripMode) {
        float3 surface = BlossomSurface(rel / center, animPhase, rimColor);
        col = mix(col, surface, .55);
        col = mix(col, rimColor, clamp(rim * 0.72, 0.0, 0.82));
        alpha = clamp(alpha + rim * 0.26 * edgeMask, 0.0, 0.97);
    }

    col = mix(col, mix(u.primaryColor.rgb, u.accentColor.rgb, 0.4), inkWave);
    alpha = clamp(alpha + inkWave * 0.55, 0.0, 0.97);

    col = mix(col, mix(u.primaryColor.rgb, u.accentColor.rgb, 0.35), clamp(orbHalo, 0.0, 0.8));
    alpha = clamp(alpha + orbHalo * 0.55 * edgeMask, 0.0, 0.96);

    col = mix(col, u.primaryColor.rgb, orbCore);
    alpha = clamp(alpha + orbCore * 0.96, 0.0, 0.98);

    float3 waveColor = mix(u.primaryColor.rgb, u.accentColor.rgb, 0.45);
    col = mix(col, waveColor, waveAlpha);
    alpha = clamp(alpha + waveAlpha * 0.92, 0.0, 0.98);

    return float4(col * alpha, alpha);
}

struct MotionBlurUniforms {
    float2 resolution;
    float2 pointerPos;
    float2 velocity; // points per second in screen space
    float time;
    float rippleProgress; // 0..1, 0 = inactive
    float4 primaryColor;
    float4 accentColor;
    float styleCode; // 0=companion, 1=ring, 2=arrow, 3=spark, 4=crosshair
    float phaseCode; // 0=idle, 1=moving, 2=clicking, 3=dragging
    float darkTheme;
    float reducedMotion;
};

vertex QuadOut motionBlurVertex(uint vid [[vertex_id]]) {
    constexpr float2 pos[6] = {
        float2(-1.0, -1.0), float2( 1.0, -1.0), float2(-1.0,  1.0),
        float2(-1.0,  1.0), float2( 1.0, -1.0), float2( 1.0,  1.0)
    };
    constexpr float2 uvs[6] = {
        float2(0.0, 1.0), float2(1.0, 1.0), float2(0.0, 0.0),
        float2(0.0, 0.0), float2(1.0, 1.0), float2(1.0, 0.0)
    };
    QuadOut out;
    out.position = float4(pos[vid], 0.0, 1.0);
    out.uv = uvs[vid];
    return out;
}

static inline float cursorCoreSdf(float2 p, float styleCode) {
    if (styleCode > 1.5 && styleCode < 2.5) {
        // Stylized pointer chevron
        float2 q = p - float2(6.0, 7.0);
        float d1 = abs(q.x - q.y * 0.55) - 3.0;
        float d2 = max(-q.y - 8.0, q.y - 8.0);
        return max(d1, d2);
    }
    if (styleCode > 3.5) {
        // Precision crosshair
        float h = max(abs(p.y) - 1.2, abs(p.x) - 11.0);
        float v = max(abs(p.x) - 1.2, abs(p.y) - 11.0);
        return min(h, v);
    }
    return length(p) - 9.0;
}

fragment float4 motionBlurFragment(QuadOut in [[stage_in]], constant MotionBlurUniforms &u [[buffer(0)]]) {
    float2 px = in.uv * u.resolution;
    float2 delta = px - u.pointerPos;
    float speed = length(u.velocity);
    float trailLen = u.reducedMotion > 0.5 ? 0.0 : clamp(speed * 0.014, 0.0, 72.0);
    float maxRadius = max(56.0, trailLen + 36.0);
    if (length(delta) > maxRadius) discard_fragment();

    float3 color = float3(0.0);
    float alpha = 0.0;

    // 11-tap directional velocity motion blur along the negative velocity vector.
    if (trailLen > 2.0) {
        float2 dir = u.velocity / max(speed, 1e-4);
        float accum = 0.0;
        for (int i = 1; i <= 11; i++) {
            float frac = float(i) / 11.0;
            float2 samplePos = u.pointerPos - dir * (trailLen * frac);
            float d = length(px - samplePos);
            float r = mix(8.5, 2.5, frac);
            float w = (1.0 - frac) * (1.0 - frac);
            accum += smoothstep(r + 2.5, r - 1.5, d) * w * 0.19;
        }
        float3 trailCol = mix(u.primaryColor.rgb, u.accentColor.rgb, 0.55);
        color = mix(color, trailCol, clamp(accum, 0.0, 0.72));
        alpha = max(alpha, clamp(accum, 0.0, 0.65));
    }

    // Click ripple ring (dual concentric wave for clear visual feedback)
    if (u.rippleProgress > 0.001 && u.rippleProgress < 1.0 && u.reducedMotion < 0.5) {
        float rippleR = mix(12.0, 46.0, u.rippleProgress);
        float rippleDist = abs(length(delta) - rippleR);
        float rippleFade = (1.0 - u.rippleProgress * 0.75) * (1.0 - u.rippleProgress * 0.75);
        float rippleMask = smoothstep(3.2, 0.7, rippleDist) * rippleFade * 0.92;
        float innerR = mix(8.0, 28.0, u.rippleProgress);
        float innerDist = abs(length(delta) - innerR);
        float innerMask = smoothstep(2.2, 0.5, innerDist) * rippleFade * 0.55;
        float combined = max(rippleMask, innerMask);
        color = mix(color, u.accentColor.rgb, combined);
        alpha = max(alpha, combined);
    }

    // Main cursor silhouette
    float dCore = cursorCoreSdf(delta, u.styleCode);
    float ringMode = (u.styleCode > 0.5 && u.styleCode < 1.5) ? 1.0 : 0.0;
    float outerBorder = smoothstep(2.4, 0.6, abs(dCore));
    float innerFill = ringMode > 0.5
        ? smoothstep(2.4, 0.4, abs(length(delta) - 10.5))
        : smoothstep(1.2, -1.2, dCore);

    float3 strokeColor = u.darkTheme > 0.5 ? float3(1.0, 1.0, 1.0) : float3(0.10, 0.12, 0.16);
    float3 fillColor = u.phaseCode > 2.5
        ? float3(0.06, 0.73, 0.51)
        : u.primaryColor.rgb;

    float softShadow = exp(-max(0.0, dCore) * 0.25) * 0.28;
    color = mix(color, float3(0.0), softShadow * (1.0 - innerFill));
    alpha = max(alpha, softShadow);

    color = mix(color, fillColor, innerFill);
    alpha = max(alpha, innerFill * 0.94);

    color = mix(color, strokeColor, outerBorder * 0.92);
    alpha = max(alpha, outerBorder * 0.96);

    if (alpha < 0.004) discard_fragment();
    return float4(color * alpha, alpha);
}

struct InkSegmentGPU {
    float2 p0;
    float2 p1;
    float4 color;
    float width;
    float opacity;
    float kind; // 0=stroke, 1=ring(center=p0, radius=p1.x), 2=rect(min=p0, max=p1), 3=markerFill(min=p0, max=p1)
    float fade;
};

struct InkUniforms {
    float2 resolution;
    float time;
    float segmentCount;
    float reducedMotion;
    float darkTheme;
    float2 _pad;
};

struct InkQuad {
    float4 position [[position]];
    float2 px;
    uint index [[flat]];
};

// Restrict each ordered primitive to its own footprint. No full-screen
// segment loop or lossy cap is needed for a long drawing.
vertex InkQuad inkTrailVertex(uint vid [[vertex_id]], uint index [[instance_id]],
                              constant InkUniforms &u [[buffer(0)]],
                              const device InkSegmentGPU *segments [[buffer(1)]]) {
    constexpr float2 corners[6] = {{0,0}, {1,0}, {0,1}, {0,1}, {1,0}, {1,1}};
    InkSegmentGPU s = segments[index];
    float2 lo = min(s.p0, s.p1), hi = max(s.p0, s.p1);
    if (s.kind == 1.0) {
        lo = s.p0 - max(4.0, s.p1.x);
        hi = s.p0 + max(4.0, s.p1.x);
    }
    float margin = max(0.0, s.width * 0.5) + 24.0;
    float2 px = mix(lo - margin, hi + margin, corners[vid]);
    InkQuad out;
    out.position = float4((px / u.resolution - 0.5) * float2(2.0, -2.0), 0, 1);
    out.px = px;
    out.index = index;
    return out;
}

static inline float sdSegment(float2 p, float2 a, float2 b) {
    float2 pa = p - a;
    float2 ba = b - a;
    float denom = max(dot(ba, ba), 1e-4);
    float h = clamp(dot(pa, ba) / denom, 0.0, 1.0);
    return length(pa - ba * h);
}

// 0x100b29d98 / 0x100aec2fc: subtract only the covered destination pixels.
fragment float4 inkEraseFragment(InkQuad in [[stage_in]], const device InkSegmentGPU *segments [[buffer(1)]]) {
    InkSegmentGPU s = segments[in.index];
    float d = s.kind == 4.0 ? sdSegment(in.px, s.p0, s.p1) - s.width * 0.5
                            : max(abs(in.px.x - (s.p0.x + s.p1.x) * 0.5) - abs(s.p1.x - s.p0.x) * 0.5,
                                  abs(in.px.y - (s.p0.y + s.p1.y) * 0.5) - abs(s.p1.y - s.p0.y) * 0.5);
    return float4(0, 0, 0, saturate(0.5 - d));
}

fragment float4 inkTrailFragment(
    InkQuad in [[stage_in]],
    constant InkUniforms &u [[buffer(0)]],
    const device InkSegmentGPU *segments [[buffer(1)]]
) {
    float2 px = in.px;
    InkSegmentGPU seg = segments[in.index];
    {
        float segAlpha = 0.0;
        float glowAlpha = 0.0;

        if (seg.kind < 0.5) {
            // Anti-aliased ink capsule segment with subtle organic glow
            float d = sdSegment(px, seg.p0, seg.p1);
            float halfW = max(1.0, seg.width * 0.5);
            segAlpha = smoothstep(halfW + 1.25, halfW - 0.85, d);
            glowAlpha = exp(-max(0.0, d - halfW) * 0.35) * 0.24;
        } else if (seg.kind < 1.5) {
            // Callout ring centered at p0 with radius p1.x
            float r = max(4.0, seg.p1.x);
            float d = abs(length(px - seg.p0) - r);
            float halfW = max(1.2, seg.width * 0.5);
            segAlpha = smoothstep(halfW + 1.2, halfW - 0.8, d);
            glowAlpha = exp(-max(0.0, d - halfW) * 0.32) * 0.28;
        } else if (seg.kind < 2.5) {
            // Rounded focus box outline (p0=min, p1=max)
            float2 c = (seg.p0 + seg.p1) * 0.5;
            float2 hs = max((seg.p1 - seg.p0) * 0.5, float2(4.0));
            float d = abs(sdRoundedRect(px - c, hs, 10.0));
            float halfW = max(1.2, seg.width * 0.5);
            segAlpha = smoothstep(halfW + 1.2, halfW - 0.8, d);
            glowAlpha = exp(-max(0.0, d - halfW) * 0.28) * 0.22;
        } else {
            // Solid marker fill (used by SharingNone leak verification & filled chips)
            float2 c = (seg.p0 + seg.p1) * 0.5;
            float2 hs = max((seg.p1 - seg.p0) * 0.5, float2(2.0));
            float d = sdRoundedRect(px - c, hs, 6.0);
            segAlpha = smoothstep(1.0, -1.0, d);
        }

        bool isDark = u.darkTheme > 0.5;
        float glowBoost = isDark ? 1.45 : 0.55;
        float a = clamp((segAlpha + glowAlpha * glowBoost) * seg.opacity * seg.fade, 0.0, 1.0);
        if (a <= 0.002) discard_fragment();
        float3 themedColor = isDark ? mix(seg.color.rgb, float3(1.0), 0.18 * segAlpha) : seg.color.rgb * 0.76;
        return float4(themedColor * a, a);
    }
}

struct ReceiptUniforms {
    float2 resolution;
    float foldProgress; // 0=folded flat, 1=fully unfolded
    float time;
    float darkTheme;
    float reducedMotion;
    float4 accentColor;
};

struct ReceiptVertexOut {
    float4 position [[position]];
    float2 uv;
    float creaseShade;
};

vertex ReceiptVertexOut receiptCardVertex(uint vid [[vertex_id]], constant ReceiptUniforms &u [[buffer(0)]]) {
    // Two hinged halves (top half anchored, bottom half folds via 3D perspective rotation)
    // 12 vertices = 2 quads (top half + bottom hinged flap)
    float progress = clamp(u.foldProgress, 0.0, 1.0);
    float angle = u.reducedMotion > 0.5 ? 0.0 : (1.0 - progress) * 1.48; // ~85 deg fold
    float c = cos(angle);
    float s = sin(angle);

    const float2 topPos[6] = {
        float2(-0.92,  0.0), float2( 0.92,  0.0), float2(-0.92,  0.90),
        float2(-0.92,  0.90), float2( 0.92,  0.0), float2( 0.92,  0.90)
    };
    const float2 topUv[6] = {
        float2(0.0, 0.5), float2(1.0, 0.5), float2(0.0, 0.0),
        float2(0.0, 0.0), float2(1.0, 0.5), float2(1.0, 0.0)
    };
    const float2 botPos[6] = {
        float2(-0.92, -0.90), float2( 0.92, -0.90), float2(-0.92,  0.0),
        float2(-0.92,  0.0),  float2( 0.92, -0.90), float2( 0.92,  0.0)
    };
    const float2 botUv[6] = {
        float2(0.0, 1.0), float2(1.0, 1.0), float2(0.0, 0.5),
        float2(0.0, 0.5), float2(1.0, 1.0), float2(1.0, 0.5)
    };

    ReceiptVertexOut out;
    if (vid < 6) {
        float2 p = topPos[vid];
        out.position = float4(p.x, p.y, 0.0, 1.0);
        out.uv = topUv[vid];
        out.creaseShade = 1.0;
    } else {
        uint bi = vid - 6;
        float2 p = botPos[bi];
        float localY = p.y; // negative downward from hinge at y=0
        float ry = localY * c;
        float rz = -localY * s;
        float persp = 1.0 / (1.0 + rz * 0.42);
        out.position = float4(p.x * persp, ry * persp, 0.0, 1.0);
        out.uv = botUv[bi];
        out.creaseShade = mix(0.68, 1.0, c);
    }
    return out;
}

fragment float4 receiptCardFragment(ReceiptVertexOut in [[stage_in]], constant ReceiptUniforms &u [[buffer(0)]]) {
    float2 px = in.uv * u.resolution;
    float2 center = u.resolution * 0.5;
    float d = sdRoundedRect(px - center, center - float2(2.0), 14.0);
    if (d > 1.5) discard_fragment();

    float mask = smoothstep(1.5, -1.0, d);
    float3 paper = u.darkTheme > 0.5
        ? float3(0.14, 0.16, 0.20)
        : float3(0.985, 0.988, 0.995);
    float3 borderCol = u.darkTheme > 0.5
        ? float3(0.32, 0.36, 0.44)
        : float3(0.82, 0.85, 0.90);

    // Subtle crease shadow along horizontal fold line (uv.y == 0.5)
    float creaseDist = abs(in.uv.y - 0.5);
    float creaseIntensity = (1.0 - clamp(u.foldProgress, 0.0, 1.0)) * exp(-creaseDist * 28.0);
    float3 col = paper * in.creaseShade * (1.0 - creaseIntensity * 0.28);

    // Subtle top accent strip
    float accentStrip = smoothstep(0.06, 0.02, in.uv.y);
    col = mix(col, u.accentColor.rgb, accentStrip * 0.22);

    float rim = smoothstep(1.8, 0.0, abs(d + 0.5));
    col = mix(col, borderCol, rim * 0.7);

    float alpha = mask * mix(0.88, 0.96, clamp(u.foldProgress, 0.0, 1.0));
    return float4(col * alpha, alpha);
}
