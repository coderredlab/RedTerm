// Read texels from the persistent attachment at identical pixel positions.
@group(0) @binding(0) var frame: texture_2d<f32>;
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
    return vec4f(vec2f(f32(i & 1u), f32(i >> 1u)) * 4. - 1., 0., 1.);
}
@fragment fn fs(@builtin(position) pixel: vec4f) -> @location(0) vec4f {
    return textureLoad(frame, vec2i(pixel.xy), 0);
}
