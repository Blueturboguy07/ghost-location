// click x y [right] : one real mouse click on the Mac runner.
import CoreGraphics; import Foundation
let a = CommandLine.arguments, p = CGPoint(x: Double(a[1])!, y: Double(a[2])!), right = a.count > 3
for (type, wait) in [(CGEventType.mouseMoved, 300_000), (right ? .rightMouseDown : .leftMouseDown, 80_000), (right ? .rightMouseUp : .leftMouseUp, 100_000)] as [(CGEventType, UInt32)] {
  CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: p, mouseButton: right ? .right : .left)!.post(tap: .cghidEventTap); usleep(wait)
}
