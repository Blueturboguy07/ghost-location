// click x y : one real mouse click on the Mac runner.
import CoreGraphics; import Foundation
let p = CGPoint(x: Double(CommandLine.arguments[1])!, y: Double(CommandLine.arguments[2])!)
for (type, wait) in [(CGEventType.mouseMoved, 300_000), (.leftMouseDown, 80_000), (.leftMouseUp, 100_000)] as [(CGEventType, UInt32)] {
  CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: p, mouseButton: .left)!.post(tap: .cghidEventTap); usleep(wait)
}
