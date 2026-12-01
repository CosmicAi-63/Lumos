// lumos-capture-helper: native capture for the macOS backend.
//
// Rust (lumos-capture/src/macos.rs) drives this process with one JSON object per
// line on stdin and reads one JSON reply per line on stdout. Logs go to stderr.
//
//   {"cmd":"permissions"}
//   {"cmd":"devices"}
//   {"cmd":"request","media":"camera"|"microphone"}   shows macOS's dialog if not asked yet
//   {"cmd":"open","dir":"<bundle>","source":{...},"fps":30,"maxShortSide":null|1080,
//    "encoder":"hardware"|"software","screenBitrate":null|bps,"cameraBitrate":null|bps,
//    "showCursor":bool,"highlightClicks":bool,"hide":{"desktopIcons","menuBar","dock","notifications":bool},"mic":null|{"deviceId":..},"system":bool,"camera":null|{"deviceId":..}}
//   {"cmd":"begin","index":0}
//   {"cmd":"end"}
//   {"cmd":"mute","on":bool}          the mic track records silence while on
//   {"cmd":"monitor","mic":null|{"deviceId":..}}   levels only, for a mic check before recording
// Besides replies, an open session or a monitor writes {"event":"level","mic":0…1} lines about 40 times a second.
//   {"cmd":"close"}
//
// Every track of a segment is its own file, and all files of a segment share one
// time origin (the host-clock time at "begin"), so they line up without offsets.

import AVFoundation
import CoreGraphics
import CoreMedia
import Foundation
import ScreenCaptureKit
import VideoToolbox

func eprint(_ s: String) { FileHandle.standardError.write(Data((s + "\n").utf8)) }

// Replies come from the command loop and level events from the capture queue: one line at a time.
let outLock = NSLock()
func send(_ o: [String: Any]) {
    guard let d = try? JSONSerialization.data(withJSONObject: o) else { return }
    outLock.lock()
    defer { outLock.unlock() }
    FileHandle.standardOutput.write(d + Data("\n".utf8))
}

/// Loudness of one mic buffer, 0 (−50 dB or quieter) to 1 (full scale).
func micLevel(_ sb: CMSampleBuffer) -> Float {
    guard let bb = CMSampleBufferGetDataBuffer(sb),
          let asbd = CMSampleBufferGetFormatDescription(sb).flatMap({ CMAudioFormatDescriptionGetStreamBasicDescription($0)?.pointee }) else { return 0 }
    let len = CMBlockBufferGetDataLength(bb)
    guard len > 0 else { return 0 }
    var bytes = [UInt8](repeating: 0, count: len)
    guard CMBlockBufferCopyDataBytes(bb, atOffset: 0, dataLength: len, destination: &bytes) == noErr else { return 0 }
    let isFloat = asbd.mFormatFlags & kAudioFormatFlagIsFloat != 0
    var sum: Double = 0
    var n = 0
    bytes.withUnsafeBytes { raw in
        switch (isFloat, asbd.mBitsPerChannel) {
        case (true, 32): for v in raw.bindMemory(to: Float.self) { sum += Double(v * v) }; n = len / 4
        case (false, 16): for v in raw.bindMemory(to: Int16.self) { let f = Double(v) / 32768; sum += f * f }; n = len / 2
        case (false, 32): for v in raw.bindMemory(to: Int32.self) { let f = Double(v) / 2147483648; sum += f * f }; n = len / 4
        default: break
        }
    }
    guard n > 0 else { return 0 }
    let db = 20 * log10(max(sqrt(sum / Double(n)), 1e-6))
    return Float(min(1, max(0, (db + 50) / 50)))
}

/// Sends the loudest level of each 25 ms as a `{"event":"level","mic":0…1}` line. Used on one queue.
final class LevelMeter {
    var peak: Float = 0
    var sentAt: UInt64 = 0
    func report(_ v: Float) {
        peak = max(peak, v)
        let now = DispatchTime.now().uptimeNanoseconds
        guard now - sentAt >= 25_000_000 else { return }
        send(["event": "level", "mic": (Double(peak) * 1000).rounded() / 1000])
        peak = 0
        sentAt = now
    }
}

/// Mic check before recording: levels only, nothing is written.
final class MicMonitor: NSObject, AVCaptureAudioDataOutputSampleBufferDelegate {
    let q = DispatchQueue(label: "lumos.monitor")
    let session = AVCaptureSession()
    let meter = LevelMeter()

    init(deviceId: String?) throws {
        super.init()
        guard let dev = deviceId.flatMap({ AVCaptureDevice(uniqueID: $0) }) ?? AVCaptureDevice.default(for: .audio) else {
            throw Fail(code: "NOT_FOUND", message: "no microphone found")
        }
        let input = try AVCaptureDeviceInput(device: dev)
        let out = AVCaptureAudioDataOutput()
        out.setSampleBufferDelegate(self, queue: q)
        guard session.canAddInput(input), session.canAddOutput(out) else {
            throw Fail(code: "BACKEND_ERROR", message: "cannot read \(dev.localizedName)")
        }
        session.addInput(input)
        session.addOutput(out)
        session.startRunning()
    }

    func captureOutput(_ output: AVCaptureOutput, didOutput sb: CMSampleBuffer, from connection: AVCaptureConnection) {
        meter.report(micLevel(sb))
    }

    func stop() { session.stopRunning() }
}

/// Overwrite a mic buffer with silence in place, so muted time keeps its length in the file.
func silence(_ sb: CMSampleBuffer) -> Bool {
    guard let bb = CMSampleBufferGetDataBuffer(sb) else { return false }
    return CMBlockBufferFillDataBytes(with: 0, blockBuffer: bb, offsetIntoDestination: 0, dataLength: CMBlockBufferGetDataLength(bb)) == noErr
}

struct Fail: Error {
    let code: String
    let message: String
}

func hostNow() -> CMTime { CMClockGetTime(CMClockGetHostTimeClock()) }
func micros(_ t: CMTime) -> Int64 { Int64((CMTimeGetSeconds(t) * 1_000_000).rounded()) }
func even(_ v: Double) -> Int { max(2, Int(v.rounded()) / 2 * 2) }

func restamp(_ sb: CMSampleBuffer, to t: CMTime) -> CMSampleBuffer? {
    var timing = CMSampleTimingInfo(duration: .invalid, presentationTimeStamp: t, decodeTimeStamp: .invalid)
    var out: CMSampleBuffer?
    CMSampleBufferCreateCopyWithNewTiming(allocator: nil, sampleBuffer: sb, sampleTimingEntryCount: 1, sampleTimingArray: &timing, sampleBufferOut: &out)
    return out
}

// MARK: - One track file

final class TrackFile {
    let kind: String
    let rel: String
    let url: URL
    let writer: AVAssetWriter
    let input: AVAssetWriterInput
    let t0: CMTime

    init(kind: String, rel: String, url: URL, video: Bool, width: Int, height: Int, fps: Int, channels: Int, bitrate: Int, software: Bool, t0: CMTime) throws {
        self.kind = kind
        self.rel = rel
        self.url = url
        self.t0 = t0
        try? FileManager.default.removeItem(at: url)
        writer = try AVAssetWriter(outputURL: url, fileType: video ? .mp4 : .m4a)
        if video {
            var settings: [String: Any] = [
                AVVideoCodecKey: AVVideoCodecType.h264,
                AVVideoWidthKey: width,
                AVVideoHeightKey: height,
                AVVideoCompressionPropertiesKey: [
                    AVVideoAverageBitRateKey: bitrate,
                    AVVideoExpectedSourceFrameRateKey: fps,
                    AVVideoMaxKeyFrameIntervalKey: fps * 2,
                    AVVideoProfileLevelKey: AVVideoProfileLevelH264HighAutoLevel,
                ],
            ]
            // Hardware (the Mac's media engine) is the default; software encodes on the CPU.
            if software {
                settings[AVVideoEncoderSpecificationKey] = [kVTVideoEncoderSpecification_EnableHardwareAcceleratedVideoEncoder as String: false]
            }
            input = AVAssetWriterInput(mediaType: .video, outputSettings: settings)
        } else {
            input = AVAssetWriterInput(mediaType: .audio, outputSettings: [
                AVFormatIDKey: kAudioFormatMPEG4AAC, AVSampleRateKey: 48000, AVNumberOfChannelsKey: channels, AVEncoderBitRateKey: 128_000,
            ])
        }
        input.expectsMediaDataInRealTime = true
        writer.add(input)
        guard writer.startWriting() else { throw writer.error ?? Fail(code: "BACKEND_ERROR", message: "cannot start writing \(rel)") }
        writer.startSession(atSourceTime: t0)
    }

    func append(_ sb: CMSampleBuffer) {
        guard CMSampleBufferGetPresentationTimeStamp(sb) >= t0, writer.status == .writing, input.isReadyForMoreMediaData else { return }
        input.append(sb)
    }

    func finish(at end: CMTime) async {
        input.markAsFinished()
        writer.endSession(atSourceTime: end)
        await withCheckedContinuation { c in writer.finishWriting { c.resume() } }
    }

    var bytes: Int { (try? FileManager.default.attributesOfItem(atPath: url.path)[.size] as? Int) ?? 0 }
}

final class Segment {
    let t0: CMTime
    let screen: TrackFile
    var mic: TrackFile?
    var sys: TrackFile?
    var cam: TrackFile?
    init(t0: CMTime, screen: TrackFile) {
        self.t0 = t0
        self.screen = screen
    }
    var all: [TrackFile] { [screen] + [mic, sys, cam].compactMap { $0 } }
}

// MARK: - Capture session

final class Session: NSObject, SCStreamOutput, SCStreamDelegate, AVCaptureVideoDataOutputSampleBufferDelegate {
    let q = DispatchQueue(label: "lumos.capture")
    let dir: URL
    let fps: Int
    var width = 0
    var height = 0
    var wantMic = false
    var wantSystem = false
    var wantCamera = false
    var softwareEncoder = false
    var screenBitrate: Int?
    var cameraBitrate: Int?
    var refresh: Task<Void, Never>?
    var stream: SCStream!
    // Window sources only: a display-wide, audio-only stream. A window filter captures just that
    // window's app, so a call or a browser playing in another app would be missing.
    var audioStream: SCStream?
    var cam: AVCaptureSession?
    var current: Segment?
    var lastScreen: CMSampleBuffer?
    var streamError: String?
    // Touched on `q` only.
    var micMuted = false
    let meter = LevelMeter()

    init(dir: URL, fps: Int) {
        self.dir = dir
        self.fps = fps
    }

    func stream(_ s: SCStream, didOutputSampleBuffer sb: CMSampleBuffer, of type: SCStreamOutputType) {
        guard sb.isValid, CMSampleBufferDataIsReady(sb) else { return }
        switch type {
        case .screen:
            guard s === stream else { return }
            guard let att = (CMSampleBufferGetSampleAttachmentsArray(sb, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]])?.first,
                  let raw = att[.status] as? Int, SCFrameStatus(rawValue: raw) == .complete else { return }
            lastScreen = sb
            current?.screen.append(sb)
        case .microphone:
            // Muted: the file gets silence of the same length; a buffer that can't be silenced is dropped.
            if micMuted && !silence(sb) { return }
            current?.mic?.append(sb)
            meter.report(micMuted ? 0 : micLevel(sb))
        case .audio: current?.sys?.append(sb)
        @unknown default: break
        }
    }

    func captureOutput(_ output: AVCaptureOutput, didOutput sb: CMSampleBuffer, from connection: AVCaptureConnection) {
        current?.cam?.append(sb)
    }

    func stream(_ s: SCStream, didStopWithError error: Error) {
        streamError = "\(error)"
        eprint("stream stopped: \(error)")
    }

    func path(_ kind: String, _ index: Int, _ ext: String) -> (rel: String, url: URL) {
        let rel = String(format: "tracks/%@/%03d.%@", kind, index, ext)
        return (rel, dir.appendingPathComponent(rel))
    }

    func begin(index: Int) throws {
        if let e = streamError { throw Fail(code: "BACKEND_ERROR", message: "capture stream stopped: \(e)") }
        let t0 = hostNow()
        func file(_ kind: String, _ dirName: String, video: Bool, w: Int = 0, h: Int = 0, ch: Int = 1, rate: Int = 0) throws -> TrackFile {
            let p = path(dirName, index, video ? "mp4" : "m4a")
            try FileManager.default.createDirectory(at: p.url.deletingLastPathComponent(), withIntermediateDirectories: true)
            return try TrackFile(kind: kind, rel: p.rel, url: p.url, video: video, width: w, height: h, fps: fps, channels: ch, bitrate: rate, software: softwareEncoder, t0: t0)
        }
        let seg = Segment(t0: t0, screen: try file("screen", "screen", video: true, w: width, h: height, rate: screenBitrate ?? bitrate(width, height, fps)))
        if wantMic { seg.mic = try file("mic", "mic", video: false, ch: 1) }
        if wantSystem { seg.sys = try file("systemAudio", "system", video: false, ch: 2) }
        if wantCamera { seg.cam = try file("camera", "camera", video: true, w: 1280, h: 720, rate: cameraBitrate ?? 1_500_000) }
        q.sync {
            current = seg
            // A still screen sends no frames; seed the segment with the last one so it never starts empty.
            if let last = lastScreen, let r = restamp(last, to: t0) { seg.screen.append(r) }
        }
    }

    func end() async throws -> [String: Any] {
        let (segOpt, tEnd): (Segment?, CMTime) = q.sync {
            let s = current
            current = nil
            return (s, hostNow())
        }
        guard let seg = segOpt else { throw Fail(code: "INVALID_STATE", message: "no open segment") }
        for t in seg.all { await t.finish(at: tEnd) }
        for t in seg.all where t.writer.status == .failed {
            throw Fail(code: "BACKEND_ERROR", message: "writing \(t.rel) failed: \(t.writer.error.map { "\($0)" } ?? "unknown")")
        }
        return [
            "ok": true,
            "durationUs": micros(tEnd - seg.t0),
            "files": seg.all.map { [$0.kind, $0.rel] },
            "bytes": seg.all.reduce(0) { $0 + $1.bytes },
        ]
    }

    func close() async {
        refresh?.cancel()
        cam?.stopRunning()
        try? await stream?.stopCapture()
        try? await audioStream?.stopCapture()
    }
}

func bitrate(_ w: Int, _ h: Int, _ fps: Int) -> Int {
    // About 0.04 bits per pixel per frame, clamped. Screen content is mostly flat UI and text, so this keeps
    // text clean while files stay small: 1080p30 is about 2.5 Mbit/s, a 2880×1800 Retina screen about 6.
    min(24_000_000, max(1_500_000, Int(Double(w * h * fps) * 0.04)))
}

// MARK: - Commands

func authState(_ s: AVAuthorizationStatus) -> String {
    switch s {
    case .authorized: return "granted"
    case .denied: return "denied"
    case .restricted: return "restricted"
    case .notDetermined: return "notRequested"
    @unknown default: return "unknown"
    }
}

func permissions() -> [String: Any] {
    [
        "ok": true,
        "screen": CGPreflightScreenCaptureAccess() ? "granted" : "denied",
        "camera": authState(AVCaptureDevice.authorizationStatus(for: .video)),
        "microphone": authState(AVCaptureDevice.authorizationStatus(for: .audio)),
    ]
}

func devices() -> [String: Any] {
    func list(_ types: [AVCaptureDevice.DeviceType], _ media: AVMediaType) -> [[String: Any]] {
        let def = AVCaptureDevice.default(for: media)?.uniqueID
        return AVCaptureDevice.DiscoverySession(deviceTypes: types, mediaType: media, position: .unspecified).devices.map {
            ["id": $0.uniqueID, "name": $0.localizedName, "default": $0.uniqueID == def]
        }
    }
    return [
        "ok": true,
        "cameras": list([.builtInWideAngleCamera, .external, .continuityCamera], .video),
        "mics": list([.microphone, .external], .audio),
    ]
}

/// Normal, visible windows of other apps. Needs Screen Recording permission.
func windows() async throws -> [String: Any] {
    // Listing windows without the permission makes macOS show its prompt; only onboarding should ask.
    guard CGPreflightScreenCaptureAccess() else {
        throw Fail(code: "PERMISSION_DENIED", message: "Screen Recording is not allowed yet")
    }
    let content: SCShareableContent
    do {
        content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
    } catch {
        throw Fail(code: "PERMISSION_DENIED", message: "cannot list windows: \(error.localizedDescription)")
    }
    let own = getppid()
    let list: [[String: Any]] = content.windows.compactMap { w in
        guard w.isOnScreen, w.windowLayer == 0, w.frame.width >= 120, w.frame.height >= 80,
              let app = w.owningApplication, app.processID != own,
              let title = w.title, !title.isEmpty else { return nil }
        return ["id": w.windowID, "app": app.applicationName, "title": title,
                "bounds": ["x": w.frame.origin.x, "y": w.frame.origin.y, "w": w.frame.width, "h": w.frame.height]]
    }
    return ["ok": true, "windows": list]
}

func ensureAccess(_ media: AVMediaType, _ what: String) async throws {
    switch AVCaptureDevice.authorizationStatus(for: media) {
    case .authorized: return
    case .notDetermined:
        if await AVCaptureDevice.requestAccess(for: media) { return }
        throw Fail(code: "PERMISSION_DENIED", message: "\(what) permission was not granted")
    default:
        throw Fail(code: "PERMISSION_DENIED", message: "\(what) permission is not granted (System Settings > Privacy & Security)")
    }
}

/// Screen elements left out of display and area captures.
struct Hide {
    var desktopIcons = false, menuBar = false, dock = false, notifications = false
    init(_ o: [String: Any]?) {
        desktopIcons = o?["desktopIcons"] as? Bool ?? false
        menuBar = o?["menuBar"] as? Bool ?? false
        dock = o?["dock"] as? Bool ?? false
        notifications = o?["notifications"] as? Bool ?? false
    }
    /// Things that can appear after recording starts, so the filter is refreshed while recording.
    var changesOverTime: Bool { desktopIcons || dock || notifications }
}

/// Windows to leave out: the panels of the app that launched this helper (the camera bubble and the
/// drawing overlay are meant to be recorded, so they stay), plus whatever the hide options name.
func hiddenWindows(_ content: SCShareableContent, _ hide: Hide) -> [SCWindow] {
    let parent = getppid()
    return content.windows.filter { w in
        guard let app = w.owningApplication else { return false }
        if app.processID == parent { return w.title != "Lumos Camera" && w.title != "Lumos Draw" }
        switch app.bundleIdentifier {
        case "com.apple.finder": return hide.desktopIcons && w.windowLayer < 0   // the desktop icon layer, not Finder windows
        case "com.apple.dock": return hide.dock && w.windowLayer >= 0            // the Dock itself, not the wallpaper
        case "com.apple.notificationcenterui": return hide.notifications
        default: return false
        }
    }
}

func displayFilter(_ d: SCDisplay, _ content: SCShareableContent, _ hide: Hide) -> SCContentFilter {
    let f: SCContentFilter
    if hide.notifications {
        // Listing apps (instead of windows) also keeps out banners that appear after this filter was made.
        let apps = content.applications.filter { $0.bundleIdentifier != "com.apple.notificationcenterui" }
        f = SCContentFilter(display: d, including: apps, exceptingWindows: hiddenWindows(content, hide))
    } else {
        f = SCContentFilter(display: d, excludingWindows: hiddenWindows(content, hide))
    }
    if #available(macOS 14.2, *) { f.includeMenuBar = !hide.menuBar }
    return f
}

func resolveFilter(_ source: [String: Any], _ content: SCShareableContent, _ hide: Hide) throws -> (SCContentFilter, String, CGRect?, SCDisplay?) {
    func display(_ id: String?) throws -> SCDisplay {
        let wanted: UInt32 = (id == nil || id == "main") ? CGMainDisplayID() : (UInt32(id!) ?? 0)
        guard let d = content.displays.first(where: { $0.displayID == wanted }) else {
            throw Fail(code: "NOT_FOUND", message: "no display '\(id ?? "main")'")
        }
        return d
    }
    switch source["kind"] as? String ?? "display" {
    case "display":
        let d = try display(source["displayId"] as? String)
        return (displayFilter(d, content, hide), "Display \(d.displayID)", nil, d)
    case "area":
        let d = try display(source["displayId"] as? String)
        guard let r = source["rect"] as? [String: Any], let x = r["x"] as? Double, let y = r["y"] as? Double,
              let w = r["w"] as? Double, let h = r["h"] as? Double, w > 0, h > 0 else {
            throw Fail(code: "INVALID_PARAMS", message: "area source needs rect {x,y,w,h}")
        }
        return (displayFilter(d, content, hide), "Area on display \(d.displayID)", CGRect(x: x, y: y, width: w, height: h), d)
    case "window":
        let id = (source["windowId"] as? NSNumber)?.uint32Value
        let app = (source["app"] as? String)?.lowercased()
        let title = (source["titleContains"] as? String)?.lowercased()
        let match = content.windows.first { w in
            if let id { return w.windowID == id }
            let appOK = app.map { w.owningApplication?.applicationName.lowercased().contains($0) ?? false } ?? true
            let titleOK = title.map { w.title?.lowercased().contains($0) ?? false } ?? true
            return (app != nil || title != nil) && appOK && titleOK && w.isOnScreen
        }
        guard let w = match else { throw Fail(code: "NOT_FOUND", message: "no matching window") }
        let name = [w.owningApplication?.applicationName, w.title].compactMap { $0 }.joined(separator: " — ")
        return (SCContentFilter(desktopIndependentWindow: w), name.isEmpty ? "Window \(w.windowID)" : name, nil, nil)
    default:
        throw Fail(code: "INVALID_PARAMS", message: "unknown source kind")
    }
}

func open(_ cmd: [String: Any]) async throws -> (Session, [String: Any]) {
    guard CGPreflightScreenCaptureAccess() else {
        throw Fail(code: "PERMISSION_DENIED", message: "Screen Recording permission is not granted")
    }
    let dir = URL(fileURLWithPath: cmd["dir"] as? String ?? "")
    let fps = cmd["fps"] as? Int ?? 30
    let source = cmd["source"] as? [String: Any] ?? ["kind": "display", "displayId": "main"]
    let mic = cmd["mic"] as? [String: Any]
    let camera = cmd["camera"] as? [String: Any]
    let system = cmd["system"] as? Bool ?? false
    // Optional limits from settings: the short side in pixels (1080 for "1080p"), and bitrates in bit/s.
    let maxShortSide = (cmd["maxShortSide"] as? Int).flatMap { $0 > 0 ? Double($0) : nil }
    let screenBitrate = (cmd["screenBitrate"] as? Int).flatMap { $0 > 0 ? $0 : nil }
    let cameraBitrate = (cmd["cameraBitrate"] as? Int).flatMap { $0 > 0 ? $0 : nil }

    if mic != nil { try await ensureAccess(.audio, "Microphone") }
    if camera != nil { try await ensureAccess(.video, "Camera") }

    let content: SCShareableContent
    do {
        content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
    } catch {
        throw Fail(code: "PERMISSION_DENIED", message: "cannot list screen content: \(error.localizedDescription)")
    }
    let hide = Hide(cmd["hide"] as? [String: Any])
    let (filter, name, area, display) = try resolveFilter(source, content, hide)

    let info = SCShareableContent.info(for: filter)
    let scale = Double(info.pointPixelScale)
    var wpx = (area?.width ?? info.contentRect.width) * scale
    var hpx = (area?.height ?? info.contentRect.height) * scale
    let cap = 3840.0
    if wpx > cap { hpx *= cap / wpx; wpx = cap }
    if let m = maxShortSide, min(wpx, hpx) > m {
        let k = m / min(wpx, hpx)
        wpx *= k
        hpx *= k
    }

    let s = Session(dir: dir, fps: fps)
    s.width = even(wpx)
    s.height = even(hpx)
    s.wantMic = mic != nil
    s.wantSystem = system
    s.wantCamera = camera != nil
    s.softwareEncoder = (cmd["encoder"] as? String) == "software"
    s.screenBitrate = screenBitrate
    s.cameraBitrate = cameraBitrate

    let cfg = SCStreamConfiguration()
    cfg.width = s.width
    cfg.height = s.height
    if let area { cfg.sourceRect = area }
    cfg.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(fps))
    cfg.pixelFormat = kCVPixelFormatType_32BGRA
    cfg.showsCursor = cmd["showCursor"] as? Bool ?? true
    if #available(macOS 15.0, *) { cfg.showMouseClicks = cmd["highlightClicks"] as? Bool ?? false }
    cfg.queueDepth = 6
    let separateAudio = system && (source["kind"] as? String) == "window"
    cfg.capturesAudio = system && !separateAudio
    cfg.excludesCurrentProcessAudio = true
    cfg.sampleRate = 48000
    cfg.channelCount = 2
    if mic != nil {
        guard #available(macOS 15.0, *) else {
            throw Fail(code: "BACKEND_ERROR", message: "microphone capture needs macOS 15 (older systems: not implemented yet)")
        }
        cfg.captureMicrophone = true
        if let id = mic?["deviceId"] as? String { cfg.microphoneCaptureDeviceID = id }
    }

    s.stream = SCStream(filter: filter, configuration: cfg, delegate: s)
    try s.stream.addStreamOutput(s, type: .screen, sampleHandlerQueue: s.q)
    if system && !separateAudio { try s.stream.addStreamOutput(s, type: .audio, sampleHandlerQueue: s.q) }
    if separateAudio {
        guard let d = content.displays.first(where: { $0.displayID == CGMainDisplayID() }) ?? content.displays.first else {
            throw Fail(code: "NOT_FOUND", message: "no display to capture system audio from")
        }
        let acfg = SCStreamConfiguration()
        acfg.width = 2
        acfg.height = 2
        acfg.minimumFrameInterval = CMTime(value: 1, timescale: 1)
        acfg.capturesAudio = true
        acfg.excludesCurrentProcessAudio = true
        acfg.sampleRate = 48000
        acfg.channelCount = 2
        let a = SCStream(filter: SCContentFilter(display: d, excludingApplications: [], exceptingWindows: []), configuration: acfg, delegate: s)
        try a.addStreamOutput(s, type: .audio, sampleHandlerQueue: s.q)
        s.audioStream = a
    }
    if mic != nil, #available(macOS 15.0, *) { try s.stream.addStreamOutput(s, type: .microphone, sampleHandlerQueue: s.q) }

    var tracks: [[String: Any]] = [["kind": "screen", "codec": "h264"]]
    if mic != nil { tracks.append(["kind": "mic", "codec": "aac"]) }
    if system { tracks.append(["kind": "systemAudio", "codec": "aac"]) }

    if camera != nil {
        let wanted = camera?["deviceId"] as? String
        // The chosen camera or none: never swap in another one when the chosen camera is missing.
        let dev = wanted.map { AVCaptureDevice(uniqueID: $0) } ?? AVCaptureDevice.default(for: .video)
        guard let dev else { throw Fail(code: "NOT_FOUND", message: wanted == nil ? "no camera found" : "the chosen camera isn't connected") }
        let c = AVCaptureSession()
        c.sessionPreset = .hd1280x720
        let input = try AVCaptureDeviceInput(device: dev)
        guard c.canAddInput(input) else { throw Fail(code: "DEVICE_BUSY", message: "cannot use camera \(dev.localizedName)") }
        c.addInput(input)
        let out = AVCaptureVideoDataOutput()
        out.alwaysDiscardsLateVideoFrames = true
        out.setSampleBufferDelegate(s, queue: s.q)
        guard c.canAddOutput(out) else { throw Fail(code: "BACKEND_ERROR", message: "cannot read camera frames") }
        c.addOutput(out)
        s.cam = c
        tracks.append(["kind": "camera", "codec": "h264", "deviceName": dev.localizedName])
    }

    do {
        try await s.stream.startCapture()
        try await s.audioStream?.startCapture()
    } catch {
        try? await s.stream.stopCapture()
        throw Fail(code: "BACKEND_ERROR", message: "cannot start capture: \(error.localizedDescription)")
    }
    s.cam?.startRunning()
    // New desktop, Dock and notification windows appear while recording; keep them out too.
    if let display, hide.changesOverTime {
        let stream = s.stream!
        s.refresh = Task {
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 1_000_000_000)
                guard let c = try? await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false),
                      let d = c.displays.first(where: { $0.displayID == display.displayID }) else { continue }
                try? await stream.updateContentFilter(displayFilter(d, c, hide))
            }
        }
    }
    return (s, ["ok": true, "sourceName": name, "tracks": tracks, "width": s.width, "height": s.height])
}

@main
struct Helper {
    static func main() async {
        // Window capture asserts (CGS_REQUIRE_INIT) unless the window-server connection exists.
        _ = CGMainDisplayID()
        var session: Session?
        var monitor: MicMonitor?
        while let line = readLine() {
            guard let cmd = (try? JSONSerialization.jsonObject(with: Data(line.utf8))) as? [String: Any], let name = cmd["cmd"] as? String else {
                send(["ok": false, "code": "INVALID_PARAMS", "message": "not a JSON command"])
                continue
            }
            do {
                switch name {
                case "permissions": send(permissions())
                case "devices": send(devices())
                case "request":
                    let media: AVMediaType = (cmd["media"] as? String) == "camera" ? .video : .audio
                    var granted = AVCaptureDevice.authorizationStatus(for: media) == .authorized
                    if AVCaptureDevice.authorizationStatus(for: media) == .notDetermined {
                        granted = await AVCaptureDevice.requestAccess(for: media)
                    }
                    send(["ok": true, "granted": granted])
                case "windows": send(try await windows())
                case "open":
                    if session != nil { throw Fail(code: "INVALID_STATE", message: "already open") }
                    let (s, reply) = try await open(cmd)
                    session = s
                    send(reply)
                case "begin":
                    guard let s = session else { throw Fail(code: "INVALID_STATE", message: "not open") }
                    try s.begin(index: cmd["index"] as? Int ?? 0)
                    send(["ok": true])
                case "monitor":
                    try await ensureAccess(.audio, "Microphone")
                    monitor?.stop()
                    monitor = try MicMonitor(deviceId: (cmd["mic"] as? [String: Any])?["deviceId"] as? String)
                    send(["ok": true])
                case "mute":
                    guard let s = session else { throw Fail(code: "INVALID_STATE", message: "not open") }
                    let on = cmd["on"] as? Bool ?? true
                    s.q.sync { s.micMuted = on }
                    send(["ok": true])
                case "end":
                    guard let s = session else { throw Fail(code: "INVALID_STATE", message: "not open") }
                    send(try await s.end())
                case "close", "quit":
                    monitor?.stop()
                    await session?.close()
                    send(["ok": true])
                    exit(0)
                default:
                    send(["ok": false, "code": "METHOD_NOT_FOUND", "message": "unknown command \(name)"])
                }
            } catch let f as Fail {
                send(["ok": false, "code": f.code, "message": f.message])
            } catch {
                send(["ok": false, "code": "BACKEND_ERROR", "message": "\(error)"])
            }
        }
        // The parent went away: stop capturing and exit.
        await session?.close()
        exit(0)
    }
}
