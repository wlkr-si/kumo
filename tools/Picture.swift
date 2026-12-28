import CoreGraphics
import CoreText
import Darwin
import Foundation
import ImageIO
import UniformTypeIdentifiers

struct PictureFailure: Error {
  let code: String
  let message: String
  init(_ message: String, code: String = "decode_failed") {
    self.code = code
    self.message = message
  }
}

struct Point: Decodable {
  let x: CGFloat
  let y: CGFloat
  let name: String
}

struct Panel: Decodable {
  let offset: UInt64
  let bytes: Int
  let turn: Int
  let crop: [Int]?
  let scale: CGFloat?
  let label: String?
  let grid: Bool?
  let boxes: [[CGFloat]]?
  let points: [Point]?
  let lines: [[CGFloat]]?
}

struct Spec: Decodable {
  let input: String
  let out: String?
  let columns: Int
  let panelWidth: Int
  let panels: [Panel]
}

struct Mark: Decodable {
  let kind: String
  let rings: [[[CGFloat]]]?
  let points: [[CGFloat]]?
  let at: [CGFloat]?
  let fill: String?
  let stroke: String?
  let color: String?
  let halo: String?
  let width: CGFloat?
  let opacity: CGFloat?
  let radius: CGFloat?
  let size: CGFloat?
  let angle: CGFloat?
  let text: String?
  let anchor: String?
  let bold: Bool?
  let round: Bool?
}

struct Backdrop: Decodable {
  let data: Data
  let turn: Int
  let height: Int?
}

struct Drawing: Decodable {
  let width: Int
  let height: Int
  let background: String
  let backdrop: Backdrop?
  let capMiddle: CGFloat
  let haloWidth: CGFloat
  let marks: [Mark]
}

struct Request: Decodable {
  let drawing: Drawing?
  let photograph: Data?
  let out: String?
  let most: Int?
}

struct PanelRect: Encodable {
  let x: Int
  let y: Int
  let width: Int
  let height: Int
}

struct Output: Encodable {
  let width: Int
  let height: Int
  let panels: [PanelRect]
  let jpeg: Data?
}

struct ErrorOutput: Encodable {
  struct Details: Encodable {
    let code: String
    let message: String
  }
  let error: Details
}

struct Tile {
  let panel: Panel
  let image: CGImage
  let crop: CGRect
  let scale: CGFloat
  let imageHeight: Int
  let height: Int

  init(_ panel: Panel, input: FileHandle, panelWidth: Int) throws {
    guard
      [0, 90, 180, 270].contains(panel.turn), (1...33_554_432).contains(panel.bytes),
      (panel.boxes ?? []).allSatisfy({ $0.count == 4 }),
      (panel.lines ?? []).allSatisfy({ $0.count == 4 })
    else { throw PictureFailure("Invalid picture panel") }
    try input.seek(toOffset: panel.offset)
    guard
      let jpeg = try input.read(upToCount: panel.bytes), jpeg.count == panel.bytes,
      let source = CGImageSourceCreateWithData(jpeg as CFData, nil),
      CGImageSourceGetType(source) == UTType.jpeg.identifier as CFString,
      let image = CGImageSourceCreateImageAtIndex(source, 0, nil)
    else { throw PictureFailure("Could not decode the stored JPEG") }
    let width = panel.turn % 180 == 0 ? image.width : image.height
    let height = panel.turn % 180 == 0 ? image.height : image.width
    let bounds = [0, 0, width, height]
    let c = panel.crop ?? bounds
    guard
      c.count == 4, c[0] >= 0, c[1] >= 0, c[2] > 0, c[3] > 0,
      c[0] < width, c[1] < height, c[2] <= width - c[0], c[3] <= height - c[1]
    else { throw PictureFailure("The crop is outside the decoded JPEG") }
    self.panel = panel
    self.image = image
    crop = CGRect(x: c[0], y: c[1], width: c[2], height: c[3])
    scale = panel.scale ?? CGFloat(panelWidth) / crop.width
    guard
      scale.isFinite, scale > 0, crop.height * scale <= 100_000_000,
      max(1, (crop.width * scale).rounded()) == CGFloat(panelWidth)
    else { throw PictureFailure("Invalid picture scale") }
    imageHeight = max(1, Int((crop.height * scale).rounded()))
    self.height = panel.grid == true && imageHeight < 44 ? max(48, imageHeight + 24) : imageHeight
  }
}

let white = CGColor(gray: 1, alpha: 1)
let dark = CGColor(gray: 0.05, alpha: 0.91)
let amber = CGColor(red: 1, green: 0.81, blue: 0.21, alpha: 1)

func makeLabel(_ string: String) -> (line: CTLine, width: CGFloat) {
  let attributes: [NSAttributedString.Key: Any] = [
    NSAttributedString.Key(kCTFontAttributeName as String): CTFontCreateWithName(
      "Menlo-Bold" as CFString, 14, nil),
    NSAttributedString.Key(kCTForegroundColorAttributeName as String): white,
  ]
  let line = CTLineCreateWithAttributedString(
    NSAttributedString(string: string, attributes: attributes))
  return (line, CGFloat(CTLineGetTypographicBounds(line, nil, nil, nil)).rounded(.up) + 10)
}

func drawLabel(_ line: CTLine, in rect: CGRect, on context: CGContext) {
  context.setFillColor(dark)
  context.fill(rect)
  context.saveGState()
  context.translateBy(x: rect.minX + 5, y: rect.minY + 16)
  context.scaleBy(x: 1, y: -1)
  context.textMatrix = .identity
  context.textPosition = .zero
  CTLineDraw(line, context)
  context.restoreGState()
}

func textLabel(_ string: String, at point: CGPoint, in bounds: CGRect, on context: CGContext) {
  let label = makeLabel(string)
  let scale = min(1, bounds.width / label.width, bounds.height / 22)
  let size = CGSize(width: label.width * scale, height: 22 * scale)
  context.saveGState()
  context.translateBy(
    x: max(bounds.minX, min(point.x, bounds.maxX - size.width)),
    y: max(bounds.minY, min(point.y, bounds.maxY - size.height)))
  context.scaleBy(x: scale, y: scale)
  drawLabel(label.line, in: CGRect(x: 0, y: 0, width: label.width, height: 22), on: context)
  context.restoreGState()
}

func stroke(_ path: CGPath, on context: CGContext, color: CGColor, width: CGFloat) {
  context.addPath(path)
  context.setStrokeColor(dark)
  context.setLineWidth(width + 2)
  context.strokePath()
  context.addPath(path)
  context.setStrokeColor(color)
  context.setLineWidth(width)
  context.strokePath()
}

func drawGrid(_ tile: Tile, in bounds: CGRect, on context: CGContext) {
  let crop = tile.crop
  let step = max(1, Int((max(crop.width, crop.height) / 10).rounded()))
  let xs = stride(from: Int(crop.minX), to: Int(crop.maxX), by: step)
  let ys = stride(from: Int(crop.minY), to: Int(crop.maxY), by: step)
  let padded = tile.height > tile.imageHeight
  let endY = CGFloat(tile.imageHeight)
  let xLabelY = padded ? max(24, endY + 2) : 3
  var labels: [CGRect] = []
  let path = CGMutablePath()
  for x in xs {
    let u = (CGFloat(x) - crop.minX + 0.5) * tile.scale
    path.addLines(between: [CGPoint(x: u, y: 0), CGPoint(x: u, y: padded ? xLabelY : endY)])
  }
  for y in ys {
    let v = (CGFloat(y) - crop.minY + 0.5) * tile.scale
    path.addLines(between: [CGPoint(x: 0, y: v), CGPoint(x: bounds.maxX, y: v)])
  }
  stroke(path, on: context, color: CGColor(gray: 1, alpha: 0.6), width: 0.75)
  func place(_ line: CTLine, _ rect: CGRect) {
    guard bounds.contains(rect),
      !labels.contains(where: { $0.intersects(rect.insetBy(dx: -2, dy: -2)) })
    else { return }
    drawLabel(line, in: rect, on: context)
    labels.append(rect)
  }
  for y in ys {
    let v = (CGFloat(y) - crop.minY + 0.5) * tile.scale
    let label = makeLabel("y \(y)")
    let top = max(0, min(v - 11, endY - 22))
    place(label.line, CGRect(x: 3, y: top, width: label.width, height: 22))
  }
  for x in xs {
    let u = (CGFloat(x) - crop.minX + 0.5) * tile.scale
    let label = makeLabel("x \(x)")
    let left = u + 3 + label.width <= bounds.maxX ? u + 3 : u - 3 - label.width
    place(label.line, CGRect(x: left, y: xLabelY, width: label.width, height: 22))
  }
}

func drawUpright(_ image: CGImage, turn: Int, on context: CGContext) {
  let w = CGFloat(image.width)
  let h = CGFloat(image.height)
  switch turn {
  case 90: context.concatenate(CGAffineTransform(a: 0, b: 1, c: -1, d: 0, tx: h, ty: 0))
  case 180: context.concatenate(CGAffineTransform(a: -1, b: 0, c: 0, d: -1, tx: w, ty: h))
  case 270: context.concatenate(CGAffineTransform(a: 0, b: -1, c: 1, d: 0, tx: 0, ty: w))
  default: break
  }
  context.translateBy(x: 0, y: h)
  context.scaleBy(x: 1, y: -1)
  context.interpolationQuality = .high
  context.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))
}

func draw(_ tile: Tile, at rect: PanelRect, on context: CGContext) {
  let bounds = CGRect(x: 0, y: 0, width: rect.width, height: rect.height)
  context.saveGState()
  context.translateBy(x: CGFloat(rect.x), y: CGFloat(rect.y))
  context.clip(to: bounds)

  context.saveGState()
  let photoBounds = CGRect(
    x: 0, y: 0, width: tile.crop.width * tile.scale, height: tile.crop.height * tile.scale)
  context.clip(to: photoBounds)
  context.scaleBy(x: tile.scale, y: tile.scale)
  context.translateBy(x: -tile.crop.minX, y: -tile.crop.minY)
  drawUpright(tile.image, turn: tile.panel.turn, on: context)
  context.restoreGState()

  func position(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
    CGPoint(x: (x - tile.crop.minX + 0.5) * tile.scale, y: (y - tile.crop.minY + 0.5) * tile.scale)
  }
  if tile.panel.grid == true {
    drawGrid(tile, in: bounds, on: context)
  }

  let path = CGMutablePath()
  for box in tile.panel.boxes ?? [] {
    let a = position(box[0], box[1])
    let b = position(box[2], box[3])
    path.addRect(CGRect(x: a.x, y: a.y, width: b.x - a.x, height: b.y - a.y))
  }
  for line in tile.panel.lines ?? [] {
    path.addLines(between: [position(line[0], line[1]), position(line[2], line[3])])
  }
  stroke(path, on: context, color: amber, width: 1.5)
  for point in tile.panel.points ?? [] {
    let p = position(point.x, point.y)
    guard bounds.contains(p) else { continue }
    let cross = CGMutablePath()
    for sign: CGFloat in [-1, 1] {
      cross.addLines(between: [
        CGPoint(x: p.x + 4 * sign, y: p.y), CGPoint(x: p.x + 12 * sign, y: p.y),
      ])
      cross.addLines(between: [
        CGPoint(x: p.x, y: p.y + 4 * sign), CGPoint(x: p.x, y: p.y + 12 * sign),
      ])
    }
    stroke(cross, on: context, color: amber, width: 1.25)
    let labelX = p.x + (p.x + 48 < bounds.maxX ? 15 : -36)
    textLabel(point.name, at: CGPoint(x: labelX, y: p.y + 9), in: bounds, on: context)
  }
  if let label = tile.panel.label {
    textLabel(label, at: CGPoint(x: 6, y: bounds.maxY - 28), in: bounds, on: context)
  }
  context.restoreGState()
}

func writeExclusive(_ data: Data, to path: String) throws {
  let fd = open(path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
  if fd < 0 {
    if errno == EEXIST {
      throw PictureFailure("Output already exists. Choose a new path.", code: "output_exists")
    }
    throw PictureFailure("Could not create the PNG output.", code: "output_unwritable")
  }
  let succeeded =
    fchmod(fd, 0o600) == 0
    && data.withUnsafeBytes { buffer in
      guard let start = buffer.baseAddress else { return false }
      var written = 0
      while written < buffer.count {
        let count = write(fd, start + written, buffer.count - written)
        if count < 0 && errno == EINTR { continue }
        if count <= 0 { return false }
        written += count
      }
      return true
    }
  let closed = close(fd)
  if !succeeded || closed != 0 {
    unlink(path)
    throw PictureFailure("Could not finish writing the PNG output.", code: "output_unwritable")
  }
}

func requireNew(_ out: String?) throws {
  var existing = stat()
  if let out, lstat(out, &existing) == 0 {
    throw PictureFailure("Output already exists. Choose a new path.", code: "output_exists")
  }
}

func canvas(_ width: Int, _ height: Int, fill: CGColor) throws -> CGContext {
  let colors = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
  guard
    width > 0, height > 0, width <= 100_000_000, height <= 100_000_000 / width,
    let context = CGContext(
      data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
      space: colors, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)
  else { throw PictureFailure("The image layout is too large to render") }
  context.setFillColor(fill)
  context.fill(CGRect(x: 0, y: 0, width: width, height: height))
  context.translateBy(x: 0, y: CGFloat(height))
  context.scaleBy(x: 1, y: -1)
  return context
}

func render(_ spec: Spec) throws -> Output {
  try requireNew(spec.out)
  guard
    (1...64).contains(spec.columns), (1...16_384).contains(spec.panelWidth),
    (1...64).contains(spec.panels.count)
  else { throw PictureFailure("Invalid panel layout") }
  let input = try FileHandle(forReadingFrom: URL(fileURLWithPath: spec.input))
  defer { try? input.close() }
  let tiles = try spec.panels.map { try Tile($0, input: input, panelWidth: spec.panelWidth) }
  let columns = min(spec.columns, tiles.count)
  let width = columns * spec.panelWidth
  var rects: [PanelRect] = []
  var y = 0
  for start in stride(from: 0, to: tiles.count, by: columns) {
    let row = tiles[start..<min(start + columns, tiles.count)]
    for (column, tile) in row.enumerated() {
      rects.append(
        PanelRect(x: column * spec.panelWidth, y: y, width: spec.panelWidth, height: tile.height))
    }
    y += row.map(\.height).max() ?? 0
  }
  let context = try canvas(width, y, fill: dark)
  for (tile, rect) in zip(tiles, rects) { draw(tile, at: rect, on: context) }
  return try encode(context, panels: rects, out: spec.out)
}

func color(_ hex: String) throws -> CGColor {
  guard hex.count == 7, hex.hasPrefix("#"), let value = UInt32(hex.dropFirst(), radix: 16)
  else { throw PictureFailure("Invalid drawing color") }
  let part = { (shift: UInt32) in CGFloat((value >> shift) & 255) / 255 }
  return CGColor(srgbRed: part(16), green: part(8), blue: part(0), alpha: 1)
}

func place(_ pair: [CGFloat]?) throws -> CGPoint {
  guard let pair, pair.count == 2, pair.allSatisfy(\.isFinite)
  else { throw PictureFailure("Invalid drawing point") }
  return CGPoint(x: pair[0] + 0.5, y: pair[1] + 0.5)
}

func drawText(_ mark: Mark, of drawing: Drawing, on context: CGContext) throws {
  guard let text = mark.text, let size = mark.size, let fill = mark.color
  else { throw PictureFailure("Invalid drawing text") }
  let font = CTFontCreateWithName(
    (mark.bold == true ? "Helvetica-Bold" : "Helvetica") as CFString, size, nil)
  let line = CTLineCreateWithAttributedString(
    NSAttributedString(
      string: text,
      attributes: [
        NSAttributedString.Key(kCTFontAttributeName as String): font,
        NSAttributedString.Key(kCTForegroundColorFromContextAttributeName as String): true,
      ]))
  let width = CGFloat(CTLineGetTypographicBounds(line, nil, nil, nil))
  let start = mark.anchor == "middle" ? -width / 2 : mark.anchor == "end" ? -width : 0
  let point = try place(mark.at)
  context.saveGState()
  context.translateBy(x: point.x, y: point.y)
  context.rotate(by: (mark.angle ?? 0) * .pi / 180)
  context.translateBy(x: start, y: size * drawing.capMiddle)
  context.scaleBy(x: 1, y: -1)
  context.textMatrix = .identity
  if let halo = mark.halo {
    context.setTextDrawingMode(.stroke)
    context.setStrokeColor(try color(halo))
    context.setLineWidth(drawing.haloWidth)
    context.setLineJoin(.round)
    context.textPosition = .zero
    CTLineDraw(line, context)
  }
  context.setTextDrawingMode(.fill)
  context.setFillColor(try color(fill))
  context.textPosition = .zero
  CTLineDraw(line, context)
  context.restoreGState()
}

func draw(_ mark: Mark, of drawing: Drawing, on context: CGContext) throws {
  if mark.kind == "text" { return try drawText(mark, of: drawing, on: context) }
  context.saveGState()
  defer { context.restoreGState() }
  context.setLineJoin(.round)
  let path = CGMutablePath()
  switch mark.kind {
  case "area":
    for ring in mark.rings ?? [] {
      path.addLines(between: try ring.map { try place($0) })
      path.closeSubpath()
    }
    context.setAlpha(mark.opacity ?? 1)
    let reach = (mark.width ?? 1) + 2
    context.beginTransparencyLayer(
      in: path.boundingBox.insetBy(dx: -reach, dy: -reach), auxiliaryInfo: nil)
    if let fill = mark.fill {
      context.addPath(path)
      context.setFillColor(try color(fill))
      context.fillPath(using: .evenOdd)
    }
    if let stroke = mark.stroke {
      context.addPath(path)
      context.setStrokeColor(try color(stroke))
      context.setLineWidth(mark.width ?? 1)
      context.strokePath()
    }
    context.endTransparencyLayer()
  case "line":
    guard let points = mark.points, let stroke = mark.stroke, let width = mark.width
    else { throw PictureFailure("Invalid drawing line") }
    path.addLines(between: try points.map { try place($0) })
    context.setLineCap(mark.round == true ? .round : .butt)
    let passes = [(mark.halo, width + drawing.haloWidth), (stroke, width)]
    for case (let stroke?, let width) in passes {
      context.addPath(path)
      context.setStrokeColor(try color(stroke))
      context.setLineWidth(width)
      context.strokePath()
    }
  case "dot":
    guard let radius = mark.radius, let fill = mark.fill
    else { throw PictureFailure("Invalid drawing dot") }
    let center = try place(mark.at)
    path.addEllipse(
      in: CGRect(
        x: center.x - radius, y: center.y - radius, width: radius * 2, height: radius * 2))
    if let halo = mark.halo {
      context.addPath(path)
      context.setStrokeColor(try color(halo))
      context.setLineWidth(drawing.haloWidth / 2)
      context.strokePath()
    }
    context.addPath(path)
    context.setFillColor(try color(fill))
    context.fillPath()
  default: throw PictureFailure("Unknown drawing mark")
  }
}

func render(_ drawing: Drawing, out: String?, most: Int?) throws -> Output {
  try requireNew(out)
  let context = try canvas(
    drawing.width, drawing.height, fill: try color(drawing.background))
  if let backdrop = drawing.backdrop {
    guard
      [0, 90, 180, 270].contains(backdrop.turn),
      let source = CGImageSourceCreateWithData(backdrop.data as CFData, nil),
      let image = CGImageSourceCreateImageAtIndex(source, 0, nil)
    else { throw PictureFailure("Could not decode the picture behind the drawing") }
    let sideways = backdrop.turn % 180 != 0
    context.saveGState()
    context.scaleBy(
      x: CGFloat(drawing.width) / CGFloat(sideways ? image.height : image.width),
      y: CGFloat(backdrop.height ?? drawing.height)
        / CGFloat(sideways ? image.width : image.height))
    drawUpright(image, turn: backdrop.turn, on: context)
    context.restoreGState()
  }
  for mark in drawing.marks { try draw(mark, of: drawing, on: context) }
  let whole = PanelRect(x: 0, y: 0, width: drawing.width, height: drawing.height)
  return try encode(context, panels: [whole], out: out, most: most ?? mostBytes)
}

func pixels(_ data: Data) throws -> Data {
  guard
    let source = CGImageSourceCreateWithData(data as CFData, nil),
    let image = CGImageSourceCreateImageAtIndex(source, 0, nil)
  else { throw PictureFailure("Could not decode the photograph") }
  let context = try canvas(image.width, image.height, fill: white)
  context.concatenate(context.ctm.inverted())
  context.interpolationQuality = .none
  context.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
  guard let bytes = context.data else { throw PictureFailure("Could not read the photograph") }
  var packed = Data()
  for side in [UInt32(image.width), UInt32(image.height), UInt32(context.bytesPerRow)] {
    withUnsafeBytes(of: side.littleEndian) { packed.append(contentsOf: $0) }
  }
  packed.append(Data(bytes: bytes, count: context.bytesPerRow * image.height))
  return packed
}

let mostBytes = 650_000

func jpeg(_ image: CGImage, _ quality: Double) throws -> Data {
  let data = NSMutableData()
  guard
    let encoder = CGImageDestinationCreateWithData(
      data, UTType.jpeg.identifier as CFString, 1, nil)
  else { throw PictureFailure("Could not create the JPEG encoder") }
  let options = [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary
  CGImageDestinationAddImage(encoder, image, options)
  guard CGImageDestinationFinalize(encoder) else {
    throw PictureFailure("Could not encode the JPEG")
  }
  return data as Data
}

func encode(
  _ context: CGContext, panels rects: [PanelRect], out: String?, most: Int = mostBytes
) throws -> Output {
  let width = context.width
  let height = context.height
  guard let image = context.makeImage() else {
    throw PictureFailure("Could not render the picture")
  }
  guard let out else {
    for quality in [0.88, 0.7, 0.5, 0.32, 0.18, 0.08] {
      if most < mostBytes && quality < 0.3 { break }
      let data = try jpeg(image, quality)
      if data.count <= most {
        return Output(width: width, height: height, panels: rects, jpeg: data)
      }
    }
    for scale in [0.8, 0.64, 0.5] where most < mostBytes {
      let small = try canvas(
        Int((CGFloat(width) * scale).rounded()), Int((CGFloat(height) * scale).rounded()),
        fill: white)
      small.translateBy(x: 0, y: CGFloat(small.height))
      small.scaleBy(x: 1, y: -1)
      small.interpolationQuality = .high
      small.draw(image, in: CGRect(x: 0, y: 0, width: small.width, height: small.height))
      guard let less = small.makeImage() else {
        throw PictureFailure("Could not render the picture")
      }
      for quality in [0.5, 0.32] {
        let data = try jpeg(less, quality)
        if data.count <= most {
          return Output(width: small.width, height: small.height, panels: rects, jpeg: data)
        }
      }
    }
    throw PictureFailure("Picture too large. Zoom in or request fewer panels.")
  }
  let png = NSMutableData()
  guard
    let encoder = CGImageDestinationCreateWithData(png, UTType.png.identifier as CFString, 1, nil)
  else { throw PictureFailure("Could not create the PNG encoder") }
  CGImageDestinationAddImage(encoder, image, nil)
  guard CGImageDestinationFinalize(encoder) else {
    throw PictureFailure("Could not encode the PNG")
  }
  try writeExclusive(png as Data, to: out)
  return Output(width: width, height: height, panels: rects, jpeg: nil)
}

func encodedPixels(_ input: Data, width w: Int, height h: Int, preview: Bool) throws -> Data {
  guard w > 0, h > 0, w <= 20_000_000, h <= 20_000_000 / w, input.count == 4 * w * h,
    let colors = CGColorSpace(name: CGColorSpace.sRGB),
    let provider = CGDataProvider(data: input as CFData),
    let image = CGImage(
      width: w, height: h, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: 4 * w,
      space: colors, bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.noneSkipLast.rawValue),
      provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent)
  else { throw PictureFailure("Could not read the texture pixels.") }
  for quality in [0.92, 0.78, 0.58, 0.38, 0.18, 0.08] {
    let result = try jpeg(image, quality)
    if !preview || result.count <= mostBytes { return result }
  }
  throw PictureFailure("Could not fit the preview within the image limit.")
}

func textureData(_ count: Int) throws -> Data? {
  var data = Data(count: count)
  let complete = try data.withUnsafeMutableBytes { bytes in
    guard let start = bytes.baseAddress else { throw PictureFailure("Invalid texture size.") }
    var offset = 0
    while offset < count {
      let n = Darwin.read(STDIN_FILENO, start.advanced(by: offset), count - offset)
      if n < 0 && errno == EINTR { continue }
      if n == 0 && offset == 0 { return false }
      guard n > 0 else { throw PictureFailure("Incomplete texture data.") }
      offset += n
    }
    return true
  }
  return complete ? data : nil
}

func textures() throws {
  let output = FileHandle.standardOutput
  while let header = try textureData(12) {
    let (length, width, height) = header.withUnsafeBytes { bytes in
      func field(_ start: Int) -> Int {
        Int(UInt32(littleEndian: bytes.loadUnaligned(fromByteOffset: start, as: UInt32.self)))
      }
      return (field(0), field(4), field(8))
    }
    guard length > 0, length <= 80_000_000 else { throw PictureFailure("Invalid texture size.") }
    try autoreleasepool {
      guard let data = try textureData(length) else { throw PictureFailure("Missing texture data.") }
      let result = try width == 0 && height == 0
        ? pixels(data) : encodedPixels(data, width: width, height: height, preview: false)
      guard result.count <= 1 << 28 else { throw PictureFailure("Texture data is too large.") }
      let size = withUnsafeBytes(of: UInt32(result.count).littleEndian) { Data($0) }
      try output.write(contentsOf: size)
      try output.write(contentsOf: result)
    }
  }
}

do {
  let args = CommandLine.arguments
  if args.count == 2 && args[1] == "--textures" {
    try textures()
    exit(0)
  }
  let input = FileHandle.standardInput.readDataToEndOfFile()
  if args.count == 2 && args[1] == "--pixels" {
    FileHandle.standardOutput.write(try pixels(input))
    exit(0)
  }
  if args.count == 4 && ["--texture", "--preview"].contains(args[1]) {
    guard let w = Int(args[2]), let h = Int(args[3])
    else { throw PictureFailure("Could not read the texture pixels.") }
    let bytes = try encodedPixels(input, width: w, height: h, preview: args[1] == "--preview")
    FileHandle.standardOutput.write(bytes)
    exit(0)
  }
  let request = try JSONDecoder().decode(Request.self, from: input)
  if let photograph = request.photograph {
    FileHandle.standardOutput.write(try pixels(photograph))
    exit(0)
  }
  let output =
    if let drawing = request.drawing {
      try render(drawing, out: request.out, most: request.most)
    } else {
      try render(try JSONDecoder().decode(Spec.self, from: input))
    }
  let data = try JSONEncoder().encode(output)
  print(String(decoding: data, as: UTF8.self))
} catch {
  let failure = error as? PictureFailure ?? PictureFailure("Could not read the picture input.")
  let output = ErrorOutput(error: .init(code: failure.code, message: failure.message))
  if let data = try? JSONEncoder().encode(output) { print(String(decoding: data, as: UTF8.self)) }
  exit(2)
}
