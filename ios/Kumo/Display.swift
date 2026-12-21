import ARKit
import MetalKit
import SwiftUI

enum Layer: UInt32, CaseIterable, Identifiable {
  case color, mesh, depth, confidence
  var id: UInt32 { rawValue }
  var title: String {
    switch self {
    case .color: "Camera"
    case .mesh: "Mesh"
    case .depth: "Depth"
    case .confidence: "Signal"
    }
  }
}

struct Viewfinder: UIViewRepresentable {
  let sensor: Scanner
  func makeCoordinator() -> Display { Display(sensor: sensor) }
  func makeUIView(context: Context) -> MTKView {
    let view = MTKView(frame: .zero, device: MTLCreateSystemDefaultDevice())
    view.depthStencilPixelFormat = .depth32Float
    view.preferredFramesPerSecond = 30
    view.backgroundColor = .black
    do {
      try context.coordinator.prepare(view)
      view.delegate = context.coordinator
    } catch {
      DispatchQueue.main.async {
        sensor.fail("Cannot start the viewfinder. \(error.localizedDescription)")
      }
    }
    return view
  }
  func updateUIView(_ view: MTKView, context: Context) {
    view.isPaused = !sensor.isRunning
  }
}

final class Display: NSObject, MTKViewDelegate {
  let scanner: Scanner
  private var cache: CVMetalTextureCache?
  private var queue: MTLCommandQueue?
  private var video: MTLRenderPipelineState?
  private var solid: MTLRenderPipelineState?
  private var lines: MTLRenderPipelineState?
  private var writeDepth: MTLDepthStencilState?
  private var testDepth: MTLDepthStencilState?
  private let slots = DispatchSemaphore(value: 2)

  init(sensor: Scanner) { self.scanner = sensor }

  func prepare(_ view: MTKView) throws {
    guard let device = view.device, let library = device.makeDefaultLibrary(),
      let q = device.makeCommandQueue(),
      CVMetalTextureCacheCreate(nil, nil, device, nil, &cache) == kCVReturnSuccess
    else { throw CaptureFault.layout }
    queue = q
    let setup = MTLRenderPipelineDescriptor()
    setup.vertexFunction = library.makeFunction(name: "fullScreen")
    setup.fragmentFunction = library.makeFunction(name: "feed")
    setup.colorAttachments[0].pixelFormat = view.colorPixelFormat
    setup.depthAttachmentPixelFormat = view.depthStencilPixelFormat
    video = try device.makeRenderPipelineState(descriptor: setup)
    setup.vertexFunction = library.makeFunction(name: "surface")
    setup.fragmentFunction = library.makeFunction(name: "ink")
    setup.colorAttachments[0].writeMask = []
    solid = try device.makeRenderPipelineState(descriptor: setup)
    setup.colorAttachments[0].writeMask = .all
    setup.colorAttachments[0].isBlendingEnabled = true
    setup.colorAttachments[0].sourceRGBBlendFactor = .sourceAlpha
    setup.colorAttachments[0].destinationRGBBlendFactor = .oneMinusSourceAlpha
    lines = try device.makeRenderPipelineState(descriptor: setup)
    let state = MTLDepthStencilDescriptor()
    state.depthCompareFunction = .lessEqual
    state.isDepthWriteEnabled = true
    writeDepth = device.makeDepthStencilState(descriptor: state)
    state.isDepthWriteEnabled = false
    testDepth = device.makeDepthStencilState(descriptor: state)
  }

  func mtkView(_ view: MTKView, drawableSizeWillChange size: CGSize) {}

  private func texture(_ image: CVPixelBuffer, _ plane: Int, _ format: MTLPixelFormat)
    -> CVMetalTexture?
  {
    guard let cache else { return nil }
    var value: CVMetalTexture?
    let planar = CVPixelBufferIsPlanar(image)
    let width = planar ? CVPixelBufferGetWidthOfPlane(image, plane) : CVPixelBufferGetWidth(image)
    let height =
      planar ? CVPixelBufferGetHeightOfPlane(image, plane) : CVPixelBufferGetHeight(image)
    CVMetalTextureCacheCreateTextureFromImage(
      nil, cache, image, nil, format, width, height, plane, &value)
    return value
  }

  func draw(in view: MTKView) {
    guard let sample = scanner.session.currentFrame, scanner.isRunning, view.bounds.width > 0,
      let video, let solid, let lines, let buffer = queue?.makeCommandBuffer()
    else { return }
    scanner.consume(sample)
    guard let d = sample.sceneDepth, let map = d.confidenceMap,
      let y = texture(sample.capturedImage, 0, .r8Unorm),
      let chroma = texture(sample.capturedImage, 1, .rg8Unorm),
      let z = texture(d.depthMap, 0, .r32Float), let quality = texture(map, 0, .r8Uint),
      let pass = view.currentRenderPassDescriptor, let drawable = view.currentDrawable,
      slots.wait(timeout: .now()) == .success
    else { return }
    guard let encoder = buffer.makeRenderCommandEncoder(descriptor: pass) else {
      slots.signal()
      return
    }
    let resources = [y, chroma, z, quality]
    let size = view.bounds.size
    let t = sample.displayTransform(for: .portrait, viewportSize: size).inverted()
    var uv = simd_float3x3(
      columns: (
        SIMD3(Float(t.a), Float(t.b), 0), SIMD3(Float(t.c), Float(t.d), 0),
        SIMD3(Float(t.tx), Float(t.ty), 1)
      ))
    var mode = scanner.layer.rawValue
    encoder.setRenderPipelineState(video)
    encoder.setVertexBytes(&uv, length: MemoryLayout<simd_float3x3>.stride, index: 0)
    encoder.setFragmentBytes(&mode, length: 4, index: 0)
    for (i, texture) in resources.enumerated() {
      encoder.setFragmentTexture(CVMetalTextureGetTexture(texture), index: i)
    }
    encoder.drawPrimitives(type: .triangle, vertexStart: 0, vertexCount: 3)
    if scanner.layer == .mesh {
      let vp =
        sample.camera.projectionMatrix(for: .portrait, viewportSize: size, zNear: 0.03, zFar: 20)
        * sample.camera.viewMatrix(for: .portrait)
      let chunks = sample.anchors.compactMap { $0 as? ARMeshAnchor }
      for wire in [false, true] {
        encoder.setRenderPipelineState(wire ? lines : solid)
        encoder.setDepthStencilState(wire ? testDepth : writeDepth)
        encoder.setTriangleFillMode(wire ? .lines : .fill)
        encoder.setDepthBias(wire ? -2 : 0, slopeScale: wire ? -1 : 0, clamp: 0)
        for anchor in chunks {
          let v = anchor.geometry.vertices
          let f = anchor.geometry.faces
          guard f.count > 0, v.format == .float3 else { continue }
          var matrix = vp * anchor.transform
          var stride = UInt32(v.stride)
          encoder.setVertexBuffer(v.buffer, offset: v.offset, index: 0)
          encoder.setVertexBytes(&matrix, length: 64, index: 1)
          encoder.setVertexBytes(&stride, length: 4, index: 2)
          encoder.drawIndexedPrimitives(
            type: .triangle, indexCount: f.count * 3,
            indexType: f.bytesPerIndex == 2 ? .uint16 : .uint32, indexBuffer: f.buffer,
            indexBufferOffset: 0)
        }
      }
    }
    encoder.endEncoding()
    buffer.present(drawable)
    buffer.addCompletedHandler { [slots] _ in
      withExtendedLifetime(resources) { _ = slots.signal() }
    }
    buffer.commit()
  }
}
