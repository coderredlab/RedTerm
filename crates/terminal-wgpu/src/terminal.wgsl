// All coordinates are physical pixels. Round shared edges once, including at
// fractional zoom. Glyphs may overhang, so paint every background first.
struct Grid {
    size: vec2f,
    cell: vec2f,
    origin: vec2f,
    cols: f32,
    first_row: f32,
    cursor: vec4f,
    cursor_color: vec4f,
}
@group(0) @binding(0) var<uniform> grid: Grid;
@group(0) @binding(1) var atlas: texture_2d<f32>;
struct Vertex {
    @builtin(position) pos: vec4f,
    @location(0) uv: vec2f,
    @location(1) @interpolate(flat) color: vec4f,
    @location(2) @interpolate(flat) ink: u32,
}
@vertex fn vs(@builtin(vertex_index) id: u32, @builtin(instance_index) i: u32,
              @location(0) bg: u32, @location(1) tile: vec4u,
              @location(2) bearing: vec2i) -> Vertex {
    return vertex(id, i, bg, tile, bearing, vec2f(0.), vec2f(0.));
}

// All regions share a single ordered instance stream. Clip the edges and
// texture coordinates together, including ink hanging out of an adjacent cell.
@vertex fn vs_patch(@builtin(vertex_index) corner: u32, @location(0) bg: u32,
                    @location(1) tile: vec4u, @location(2) bearing: vec2i,
                    @location(3) key: u32, @location(4) clip: vec4u) -> Vertex {
    let id = corner + (key >> 30u) * 4u;
    return vertex(id, key & 0x3fffffffu, bg, tile, bearing, vec2f(clip.xy), vec2f(clip.zw));
}

fn vertex(id: u32, i: u32, bg: u32, tile: vec4u, bearing: vec2i,
          low: vec2f, high: vec2f) -> Vertex {
    let corner = vec2f(f32(id & 1u), f32((id >> 1u) & 1u));
    let cols = u32(grid.cols);
    let cell = vec2f(vec2u(i % cols, i / cols + u32(grid.first_row)));
    let start = floor(cell * grid.cell + grid.origin + 0.5);
    let end = floor((cell + 1.) * grid.cell + grid.origin + 0.5);
    let ink = id >= 4u && id < 8u;
    var xy = select(mix(start,end,corner), start + vec2f(bearing) + corner * vec2f(tile.zw), ink);
    var color = vec4f(vec3f(vec3u(bg >> 16u, bg >> 8u, bg) & vec3u(255u)) / 255., 1.);
    // The render pass already cleared the default background.
    if id < 4u && (bg & 0x1000000u) != 0u { xy = vec2f(0.); }
    if id >= 12u {
        xy = corner * grid.size;
    } else if id >= 8u {
        xy = grid.cursor.xy + corner * grid.cursor.zw;
        color = grid.cursor_color;
    }
    var uv = vec2f(tile.xy) + corner * vec2f(tile.zw);
    if high.x > 0. {
        let clipped = clamp(xy, low, high);
        uv += clipped - xy;
        xy = clipped;
    }
    var out: Vertex;
    out.pos = vec4f(xy / grid.size * vec2f(2., -2.) + vec2f(-1., 1.), 0., 1.);
    out.uv = uv;
    out.color = color;
    out.ink = u32(ink);
    return out;
}
@fragment fn fs(v: Vertex) -> @location(0) vec4f {
    if v.ink != 0u { return textureLoad(atlas, vec2i(floor(v.uv)), 0); }
    return v.color;
}
