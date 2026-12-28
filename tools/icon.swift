// Renders the icon of an app bundle as macOS itself shows it (icns or asset catalog) and writes it as AVIF.
// Usage: swift tools/icon.swift <App.app> <out-prefix>   ->  <out-prefix>-512.avif and <out-prefix>-128.avif
// CI runs this on a throwaway runner. The catalog never holds icon bytes that a vendor or a contributor supplied,
// only what Apple's encoder writes here. The encoder adds no Exif or XMP; tools/icon-check.ts refuses any file with
// more than the image, its alpha and their properties.
import AppKit
import ImageIO

/// Quality 0.85: about 11 KB at 512 px and 3 KB at 128 px, with no visible loss (README, "Icons"). A detailed icon can
/// come out larger than tools/icon-check.ts allows (64 KB at 512 px, 16 KB at 128 px): then step the quality down until
/// it fits, and fail only when even the lowest step does not.
let qualities = [0.85, 0.75, 0.65, 0.55, 0.45]
let maxBytes = [512: 64 * 1024, 128: 16 * 1024]

let args = CommandLine.arguments
guard args.count == 3 else {
    FileHandle.standardError.write("usage: icon.swift <App.app> <out-prefix>\n".data(using: .utf8)!)
    exit(2)
}
let icon = NSWorkspace.shared.icon(forFile: args[1])
for size in [512, 128] {
    guard let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: size, pixelsHigh: size, bitsPerSample: 8,
                                     samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB,
                                     bytesPerRow: 0, bitsPerPixel: 0) else { exit(1) }
    rep.size = NSSize(width: size, height: size)
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
    icon.draw(in: NSRect(x: 0, y: 0, width: size, height: size))
    NSGraphicsContext.restoreGraphicsState()
    guard let image = rep.cgImage else { exit(1) }
    var encoded: Data?
    for quality in qualities {
        let data = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(data, "public.avif" as CFString, 1, nil) else { exit(1) }
        CGImageDestinationAddImage(dest, image, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
        guard CGImageDestinationFinalize(dest) else { exit(1) }
        encoded = data as Data
        if data.length <= maxBytes[size]! { break }
    }
    try encoded!.write(to: URL(fileURLWithPath: "\(args[2])-\(size).avif"))
}
