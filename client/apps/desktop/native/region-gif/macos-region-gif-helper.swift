import AVFoundation
import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

let args = CommandLine.arguments
guard args.count == 6 else { exit(2) }
let input = URL(fileURLWithPath: args[1])
guard let width = Double(args[2]), let height = Double(args[3]), let scale = Double(args[4]) else {
  exit(2)
}
let asset = AVURLAsset(url: input)
let seconds = asset.duration.seconds
guard seconds.isFinite, seconds > 0,
      let track = asset.tracks(withMediaType: .video).first else { exit(1) }
let size = CGRect(origin: .zero, size: track.naturalSize).applying(track.preferredTransform).size
let actualWidth: Double = Swift.abs(Double(size.width))
let actualHeight: Double = Swift.abs(Double(size.height))
func matchesRegion(scale factor: Double) -> Bool {
  let widthDifference = Swift.abs(actualWidth - width * factor)
  let heightDifference = Swift.abs(actualHeight - height * factor)
  return widthDifference <= 2.0 && heightDifference <= 2.0
}
guard matchesRegion(scale: 1.0) || matchesRegion(scale: scale) else { exit(1) }
if args[5] == "-" { exit(0) }
let output = URL(fileURLWithPath: args[5])

let rate = 8.0
let count = max(1, Int(ceil(min(seconds, 30) * rate)))
let generator = AVAssetImageGenerator(asset: asset)
generator.appliesPreferredTrackTransform = true
generator.maximumSize = CGSize(width: 800, height: 800)
generator.requestedTimeToleranceBefore = CMTime(value: 1, timescale: 16)
generator.requestedTimeToleranceAfter = CMTime(value: 1, timescale: 16)
guard let gif = CGImageDestinationCreateWithURL(output as CFURL, UTType.gif.identifier as CFString, count, nil) else {
  exit(1)
}
CGImageDestinationSetProperties(gif, [
  kCGImagePropertyGIFDictionary: [kCGImagePropertyGIFLoopCount: 0],
] as CFDictionary)
for frame in 0..<count {
  let time = CMTime(seconds: Double(frame) / rate, preferredTimescale: 600)
  guard let image = try? generator.copyCGImage(at: time, actualTime: nil) else { exit(1) }
  CGImageDestinationAddImage(gif, image, [
    kCGImagePropertyGIFDictionary: [kCGImagePropertyGIFDelayTime: 1 / rate],
  ] as CFDictionary)
}
exit(CGImageDestinationFinalize(gif) ? 0 : 1)
