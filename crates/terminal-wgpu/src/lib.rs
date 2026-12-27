//! One renderer for every RedTerm WebView. No operating-system window handles,
//! credentials, terminal input, or application state cross this interface.
#![cfg(target_arch = "wasm32")]
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use wasm_bindgen::prelude::*;
use web_sys::HtmlCanvasElement;

// Background, atlas origin and extent, signed bearings. The WebGL 2
// and WebGPU vertex fetchers both widen 16-bit attributes for WGSL.
const WORDS: u32 = 4;
const STRIDE: u64 = WORDS as u64 * 4;
const SIDE: u32 = 2048;
const MAX_CELLS: u32 = 512 * 256;

const PATCH_WORDS: u32 = 7;
const MAX_PATCH_CELLS: u32 = 16384;
const PATCH_STRIDE: u64 = PATCH_WORDS as u64 * 4;

struct RegionRenderer {
    pipeline: wgpu::RenderPipeline,
    group: wgpu::BindGroup,
    vertices: wgpu::Buffer,
    blit: wgpu::RenderPipeline,
}

struct RetainedFrame {
    color: wgpu::TextureView,
    source: wgpu::BindGroup,
}

#[wasm_bindgen]
pub struct TerminalGpu {
    surface: wgpu::Surface<'static>,
    config: wgpu::SurfaceConfiguration,
    device: wgpu::Device,
    queue: wgpu::Queue,
    pipeline: wgpu::RenderPipeline,
    group: wgpu::BindGroup,
    regions: Option<RegionRenderer>,
    retained: Option<RetainedFrame>,
    uniform: wgpu::Buffer,
    vertex: wgpu::Buffer,
    atlas: wgpu::Texture,
    failed: Arc<AtomicBool>,
}

#[wasm_bindgen]
pub async fn create(
    canvas: HtmlCanvasElement,
    webgpu: bool,
    regions: bool,
) -> Result<TerminalGpu, JsValue> {
    let instance = wgpu::Instance::new(&wgpu::InstanceDescriptor {
        backends: if webgpu {
            wgpu::Backends::BROWSER_WEBGPU
        } else {
            wgpu::Backends::GL
        },
        ..Default::default()
    });
    let surface = instance
        .create_surface(wgpu::SurfaceTarget::Canvas(canvas))
        .map_err(|e| e.to_string())?;
    let adapter = instance
        .request_adapter(&wgpu::RequestAdapterOptions {
            compatible_surface: Some(&surface),
            power_preference: wgpu::PowerPreference::LowPower,
            force_fallback_adapter: false,
        })
        .await
        .ok_or("No GPU adapter")?;
    let (device, queue) = adapter
        .request_device(
            &wgpu::DeviceDescriptor {
                // This pipeline writes a single color attachment. WebGL 2
                // adapters can expose fewer than the eight in wgpu's defaults.
                required_limits: wgpu::Limits {
                    max_color_attachments: 1,
                    ..wgpu::Limits::downlevel_webgl2_defaults().using_resolution(adapter.limits())
                },
                ..Default::default()
            },
            None,
        )
        .await
        .map_err(|e| e.to_string())?;
    let failed = Arc::new(AtomicBool::new(false));
    // wgpu 24 drops the wasm closure registered with GPUDevice.lost before
    // the promise resolves. The WebView observes that device directly.
    if !webgpu {
        let lost = failed.clone();
        device.set_device_lost_callback(move |_, _| lost.store(true, Ordering::Relaxed));
        let errors = failed.clone();
        device.on_uncaptured_error(Box::new(move |_| errors.store(true, Ordering::Relaxed)));
    }
    let mut config = surface
        .get_default_config(&adapter, 1, 1)
        .ok_or("No compatible surface")?;
    config.format = surface
        .get_capabilities(&adapter)
        .formats
        .into_iter()
        .find(|f| {
            matches!(
                f,
                wgpu::TextureFormat::Bgra8Unorm | wgpu::TextureFormat::Rgba8Unorm
            )
        })
        .ok_or("No linear surface")?;
    // First draw always configures the surface using the actual backing size.
    config.width = 0;
    let atlas = device.create_texture(&wgpu::TextureDescriptor {
        label: Some("Glyph atlas"),
        size: wgpu::Extent3d {
            width: SIDE,
            height: SIDE,
            depth_or_array_layers: 1,
        },
        mip_level_count: 1,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        format: wgpu::TextureFormat::Rgba8Unorm,
        usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
        view_formats: &[],
    });
    device.push_error_scope(wgpu::ErrorFilter::Validation);
    let shader = device.create_shader_module(wgpu::include_wgsl!("terminal.wgsl"));
    let make_pipeline = |name, stride, attributes: &[wgpu::VertexAttribute]| {
        device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("Terminal"),
            layout: None,
            vertex: wgpu::VertexState {
                module: &shader,
                entry_point: Some(name),
                compilation_options: Default::default(),
                buffers: &[wgpu::VertexBufferLayout {
                    array_stride: stride,
                    step_mode: wgpu::VertexStepMode::Instance,
                    attributes,
                }],
            },
            fragment: Some(wgpu::FragmentState {
                module: &shader,
                entry_point: Some("fs"),
                compilation_options: Default::default(),
                targets: &[Some(wgpu::ColorTargetState {
                    format: config.format,
                    blend: Some(wgpu::BlendState::ALPHA_BLENDING),
                    write_mask: wgpu::ColorWrites::ALL,
                })],
            }),
            primitive: wgpu::PrimitiveState {
                topology: wgpu::PrimitiveTopology::TriangleStrip,
                ..Default::default()
            },
            depth_stencil: None,
            multisample: Default::default(),
            multiview: None,
            cache: None,
        })
    };
    let pipeline = make_pipeline(
        "vs",
        STRIDE,
        &wgpu::vertex_attr_array![0=>Uint32,1=>Uint16x4,2=>Sint16x2],
    );
    let uniform = device.create_buffer(&wgpu::BufferDescriptor {
        label: Some("Grid"),
        size: 64,
        usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
        mapped_at_creation: false,
    });
    let vertex = device.create_buffer(&wgpu::BufferDescriptor {
        label: Some("Terminal cells"),
        size: STRIDE * u64::from(MAX_CELLS),
        usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
        mapped_at_creation: false,
    });
    let make_group = |pipeline: &wgpu::RenderPipeline| {
        device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("Terminal"),
            layout: &pipeline.get_bind_group_layout(0),
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: uniform.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: wgpu::BindingResource::TextureView(
                        &atlas.create_view(&Default::default()),
                    ),
                },
            ],
        })
    };
    let group = make_group(&pipeline);
    // Only allocate the additional pipelines and buffer in a regions build.
    let regions = regions.then(|| {
        let patch_pipeline = make_pipeline(
            "vs_patch",
            PATCH_STRIDE,
            &wgpu::vertex_attr_array![0=>Uint32,1=>Uint16x4,2=>Sint16x2,3=>Uint32,4=>Uint16x4],
        );
        let copy_shader = device.create_shader_module(wgpu::include_wgsl!("present.wgsl"));
        let blit = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("Present retained terminal"),
            layout: None,
            vertex: wgpu::VertexState {
                module: &copy_shader,
                entry_point: Some("vs"),
                compilation_options: Default::default(),
                buffers: &[],
            },
            fragment: Some(wgpu::FragmentState {
                module: &copy_shader,
                entry_point: Some("fs"),
                compilation_options: Default::default(),
                targets: &[Some(wgpu::ColorTargetState {
                    format: config.format,
                    blend: None,
                    write_mask: wgpu::ColorWrites::ALL,
                })],
            }),
            primitive: Default::default(),
            depth_stencil: None,
            multisample: Default::default(),
            multiview: None,
            cache: None,
        });
        let patches = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("Changed terminal regions"),
            size: PATCH_STRIDE * u64::from(MAX_PATCH_CELLS),
            usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        RegionRenderer {
            group: make_group(&patch_pipeline),
            pipeline: patch_pipeline,
            vertices: patches,
            blit,
        }
    });
    if let Some(e) = device.pop_error_scope().await {
        return Err(e.to_string().into());
    }
    Ok(TerminalGpu {
        surface,
        config,
        device,
        queue,
        pipeline,
        group,
        regions,
        retained: None,
        uniform,
        vertex,
        atlas,
        failed,
    })
}

#[wasm_bindgen]
impl TerminalGpu {
    pub fn tile(&self, x: u32, y: u32, w: u32, h: u32, rgba: &[u8]) -> Result<(), JsValue> {
        if w == 0
            || h == 0
            || w > SIDE
            || h > SIDE
            || x > SIDE - w
            || y > SIDE - h
            || rgba.len() != (4 * w * h) as usize
        {
            return Err("Invalid glyph".into());
        }
        self.queue.write_texture(
            wgpu::TexelCopyTextureInfo {
                texture: &self.atlas,
                mip_level: 0,
                origin: wgpu::Origin3d { x, y, z: 0 },
                aspect: wgpu::TextureAspect::All,
            },
            rgba,
            wgpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(w * 4),
                rows_per_image: None,
            },
            wgpu::Extent3d {
                width: w,
                height: h,
                depth_or_array_layers: 1,
            },
        );
        Ok(())
    }

    // An additional distant span can be uploaded without acquiring or
    // presenting another frame. Both writes precede the same draw submission.
    #[wasm_bindgen(js_name = writeCells)]
    pub fn write_cells(&self, first: u32, data: &[u32]) -> Result<(), JsValue> {
        if first > MAX_CELLS
            || data.len() % WORDS as usize != 0
            || data.len() > ((MAX_CELLS - first) * WORDS) as usize
        {
            return Err("Invalid cell span".into());
        }
        if !data.is_empty() {
            self.queue.write_buffer(
                &self.vertex,
                u64::from(first) * STRIDE,
                bytemuck::cast_slice(data),
            );
        }
        Ok(())
    }

    pub fn draw(
        &mut self,
        grid: &[f32],
        bg: u32,
        count: u32,
        first: u32,
        data: &[u32],
    ) -> Result<(), JsValue> {
        self.render(grid, bg, count, first, data, None)
    }

    #[wasm_bindgen(js_name = releaseCache)]
    pub fn release_cache(&mut self) {
        self.retained = None;
    }

    // Empty patches seed a new persistent GPU texture from the complete grid.
    // Subsequent calls load the texture, clearing only the damaged rectangles.
    #[wasm_bindgen(js_name = drawCached)]
    pub fn draw_cached(
        &mut self,
        grid: &[f32],
        bg: u32,
        count: u32,
        first: u32,
        data: &[u32],
        patches: &[u32],
    ) -> Result<(), JsValue> {
        self.render(grid, bg, count, first, data, Some(patches))
    }
}

impl TerminalGpu {
    fn render(
        &mut self,
        grid: &[f32],
        bg: u32,
        count: u32,
        first: u32,
        data: &[u32],
        cache: Option<&[u32]>,
    ) -> Result<(), JsValue> {
        if self.failed.load(Ordering::Relaxed) {
            return Err("GPU device lost".into());
        }
        if grid.len() != 16
            || !grid.iter().all(|n| n.is_finite())
            || grid[3] <= 0.
            || grid[6] < 1.
            || grid[6] > count as f32
            || count == 0
            || count > MAX_CELLS
            || grid[7] < 0.
            || grid[7].fract() != 0.
            || grid[7] > (MAX_CELLS - count) as f32
            || first > count
            || data.len() % WORDS as usize != 0
            || data.len() > ((count - first) * WORDS) as usize
        {
            return Err("Invalid terminal grid".into());
        }
        let (w, h) = (grid[0] as u32, grid[1] as u32);
        if w == 0 || h == 0 || w.max(h) > self.device.limits().max_texture_dimension_2d {
            return Err("Invalid surface size".into());
        }
        let renderer = if cache.is_some() {
            Some(
                self.regions
                    .as_ref()
                    .ok_or("Region rendering is disabled")?,
            )
        } else {
            None
        };
        let patches = cache.unwrap_or_default();
        let partial = !patches.is_empty();
        let resized = self.config.width != w || self.config.height != h;
        if let Some(regions) = renderer {
            if partial {
                if self.retained.is_none()
                    || resized
                    || patches.len() % PATCH_WORDS as usize != 0
                    || patches.len() > (MAX_PATCH_CELLS * PATCH_WORDS) as usize
                {
                    return Err("Invalid retained frame".into());
                }
                self.queue
                    .write_buffer(&regions.vertices, 0, bytemuck::cast_slice(patches));
            } else if resized || self.retained.is_none() {
                let texture = self.device.create_texture(&wgpu::TextureDescriptor {
                    label: Some("Retained terminal frame"),
                    size: wgpu::Extent3d {
                        width: w,
                        height: h,
                        depth_or_array_layers: 1,
                    },
                    mip_level_count: 1,
                    sample_count: 1,
                    dimension: wgpu::TextureDimension::D2,
                    format: self.config.format,
                    usage: wgpu::TextureUsages::TEXTURE_BINDING
                        | wgpu::TextureUsages::RENDER_ATTACHMENT,
                    view_formats: &[],
                });
                let color = texture.create_view(&Default::default());
                let source = self.device.create_bind_group(&wgpu::BindGroupDescriptor {
                    label: None,
                    layout: &regions.blit.get_bind_group_layout(0),
                    entries: &[wgpu::BindGroupEntry {
                        binding: 0,
                        resource: wgpu::BindingResource::TextureView(&color),
                    }],
                });
                self.retained = Some(RetainedFrame { color, source });
            }
        } else {
            self.retained = None;
        }
        if resized {
            self.config.width = w;
            self.config.height = h;
            self.surface.configure(&self.device, &self.config);
        }
        let image = self
            .surface
            .get_current_texture()
            .map_err(|e| e.to_string())?;
        // The caller can slide the viewport forward in the existing
        // vertex buffer. Only the newly exposed rows need an upload.
        let base = grid[7] as u32;
        self.write_cells(base + first, data)?;
        // Draw only rows intersecting this surface, including neighbouring
        // glyph overhang. Slice the vertex buffer so WebGL 2 can start at
        // instance zero while the shader still knows the absolute row.
        let cols = grid[6] as u32;
        let rows = count.div_ceil(cols);
        let top = ((-grid[5] / grid[3]).floor() as u32)
            .saturating_sub(1)
            .min(rows - 1);
        let bottom = (((h as f32 - grid[5]) / grid[3]).ceil() as u32)
            .saturating_add(1)
            .clamp(top + 1, rows);
        let offset = u64::from(base + top * cols) * STRIDE;
        let visible = (bottom * cols).min(count) - top * cols;
        let mut params = [0.0f32; 16];
        params.copy_from_slice(grid);
        params[7] = if partial { 0. } else { top as f32 };
        self.queue
            .write_buffer(&self.uniform, 0, bytemuck::bytes_of(&params));
        let view = image.texture.create_view(&Default::default());
        let mut encoder = self.device.create_command_encoder(&Default::default());
        {
            let channel = |n: u32| ((bg >> n) & 255) as f64 / 255.;
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("Paint terminal"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: self.retained.as_ref().map_or(&view, |f| &f.color),
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load: if partial {
                            wgpu::LoadOp::Load
                        } else {
                            wgpu::LoadOp::Clear(wgpu::Color {
                                r: channel(16),
                                g: channel(8),
                                b: channel(0),
                                a: 1.,
                            })
                        },
                        store: wgpu::StoreOp::Store,
                    },
                })],
                ..Default::default()
            });
            if let Some(regions) = renderer.filter(|_| partial) {
                pass.set_pipeline(&regions.pipeline);
                pass.set_bind_group(0, &regions.group, &[]);
                pass.set_vertex_buffer(0, regions.vertices.slice(..));
                pass.draw(0..4, 0..patches.len() as u32 / PATCH_WORDS);
            } else {
                pass.set_pipeline(&self.pipeline);
                pass.set_bind_group(0, &self.group, &[]);
                pass.set_vertex_buffer(0, self.vertex.slice(offset..));
                pass.draw(0..4, 0..visible);
                pass.draw(4..8, 0..visible);
                if grid[10] > 0. {
                    pass.draw(8..12, 0..1);
                }
            }
        }
        if let (Some(regions), Some(frame)) = (renderer, &self.retained) {
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("Present terminal"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &view,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Clear(wgpu::Color::BLACK),
                        store: wgpu::StoreOp::Store,
                    },
                })],
                ..Default::default()
            });
            pass.set_pipeline(&regions.blit);
            pass.set_bind_group(0, &frame.source, &[]);
            pass.draw(0..3, 0..1);
        }
        self.queue.submit([encoder.finish()]);
        image.present();
        Ok(())
    }
}
