import AudioToolbox
import AVFoundation
import CoreGraphics
import Foundation

// Talks to CoreAudio for the Dante TTS gateway.
//   audio-route mic
//       prints "busy\t<device>" or "idle". Exit 0. A real capture device
//       that is running means a call or meeting on this Mac, including an
//       iPhone call handed off to Plato (that call uses the Logitech BRIO).
//   audio-route media
//       prints which running players would be ducked, and which browsers are
//       left alone because they currently have the microphone open.
//   audio-route play <wav> <output-device-name> <volume 0-1>
//       plays the file on that device only. Does not change the system
//       default output, so a live call keeps its own speakers. YouTube and
//       other media players are pulled down for the length of the line once
//       this binary has System Audio Recording permission. Until then the
//       tap would come back silent, so nothing is muted. A browser whose
//       own audio process is capturing a mic is not touched either, because
//       that mix also carries the Meet caller.

let virtualInputs: Set<String> = [
    "Dante Virtual Soundcard",
    "Dante USB I/O Module",
    "NDI Audio",
    "Steam Streaming Microphone",
    "Steam Streaming Speakers",
]

func stringProp(_ id: AudioObjectID, _ selector: AudioObjectPropertySelector) -> String {
    var addr = AudioObjectPropertyAddress(
        mSelector: selector,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain)
    var s: Unmanaged<CFString>?
    var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
    let err = AudioObjectGetPropertyData(id, &addr, 0, nil, &size, &s)
    if err != noErr { return "" }
    return (s?.takeRetainedValue() as String?) ?? ""
}

func u32Prop(_ id: AudioObjectID, _ selector: AudioObjectPropertySelector) -> UInt32? {
    var addr = AudioObjectPropertyAddress(
        mSelector: selector,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain)
    var value: UInt32 = 0
    var size = UInt32(MemoryLayout<UInt32>.size)
    let err = AudioObjectGetPropertyData(id, &addr, 0, nil, &size, &value)
    return err == noErr ? value : nil
}

func streamCount(_ id: AudioObjectID, _ scope: AudioObjectPropertyScope) -> Int {
    var addr = AudioObjectPropertyAddress(
        mSelector: kAudioDevicePropertyStreams,
        mScope: scope,
        mElement: kAudioObjectPropertyElementMain)
    var size: UInt32 = 0
    let err = AudioObjectGetPropertyDataSize(id, &addr, 0, nil, &size)
    if err != noErr { return 0 }
    return Int(size) / MemoryLayout<AudioStreamID>.size
}

func devices() -> [AudioDeviceID] {
    var addr = AudioObjectPropertyAddress(
        mSelector: kAudioHardwarePropertyDevices,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain)
    var size: UInt32 = 0
    let sys = AudioObjectID(kAudioObjectSystemObject)
    guard AudioObjectGetPropertyDataSize(sys, &addr, 0, nil, &size) == noErr else { return [] }
    let n = Int(size) / MemoryLayout<AudioDeviceID>.size
    var devs = [AudioDeviceID](repeating: 0, count: n)
    guard AudioObjectGetPropertyData(sys, &addr, 0, nil, &size, &devs) == noErr else { return [] }
    return devs
}

func outputDevice(matching target: String) -> AudioDeviceID? {
    let outputs = devices().filter { streamCount($0, kAudioDevicePropertyScopeOutput) > 0 }
    if let byUID = outputs.first(where: { stringProp($0, kAudioDevicePropertyDeviceUID) == target }) {
        return byUID
    }
    return outputs.first { stringProp($0, kAudioDevicePropertyDeviceNameCFString) == target }
}

func busyMics() -> [String] {
    var names: [String] = []
    for id in devices() {
        let name = stringProp(id, kAudioDevicePropertyDeviceNameCFString)
        if name.isEmpty || virtualInputs.contains(name) { continue }
        if streamCount(id, kAudioDevicePropertyScopeInput) == 0 { continue }
        if (u32Prop(id, kAudioDevicePropertyDeviceIsRunningSomewhere) ?? 0) == 0 { continue }
        names.append(name)
    }
    return names
}

@_silgen_name("proc_pidpath")
func proc_pidpath(_ pid: Int32, _ buffer: UnsafeMutablePointer<UInt8>, _ buffersize: UInt32) -> Int32

func processObjects() -> [AudioObjectID] {
    var addr = AudioObjectPropertyAddress(
        mSelector: kAudioHardwarePropertyProcessObjectList,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain)
    var size: UInt32 = 0
    let sys = AudioObjectID(kAudioObjectSystemObject)
    guard AudioObjectGetPropertyDataSize(sys, &addr, 0, nil, &size) == noErr else { return [] }
    let n = Int(size) / MemoryLayout<AudioObjectID>.size
    var ids = [AudioObjectID](repeating: 0, count: max(n, 0))
    guard n > 0, AudioObjectGetPropertyData(sys, &addr, 0, nil, &size, &ids) == noErr else { return [] }
    return ids
}

func processPID(_ id: AudioObjectID) -> pid_t? {
    var addr = AudioObjectPropertyAddress(
        mSelector: kAudioProcessPropertyPID,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain)
    var pid: pid_t = 0
    var size = UInt32(MemoryLayout<pid_t>.size)
    guard AudioObjectGetPropertyData(id, &addr, 0, nil, &size, &pid) == noErr else { return nil }
    return pid
}

func processFlag(_ id: AudioObjectID, _ selector: AudioObjectPropertySelector) -> Bool {
    var addr = AudioObjectPropertyAddress(
        mSelector: selector,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain)
    var value: UInt32 = 0
    var size = UInt32(MemoryLayout<UInt32>.size)
    guard AudioObjectGetPropertyData(id, &addr, 0, nil, &size, &value) == noErr else { return false }
    return value != 0
}

func processRunningOutput(_ id: AudioObjectID) -> Bool {
    processFlag(id, kAudioProcessPropertyIsRunningOutput)
}

func processRunningInput(_ id: AudioObjectID) -> Bool {
    processFlag(id, kAudioProcessPropertyIsRunningInput)
}

func execBase(_ pid: pid_t) -> String {
    var buf = [UInt8](repeating: 0, count: 4096)
    let n = proc_pidpath(pid, &buf, UInt32(buf.count))
    guard n > 0 else { return "" }
    let path = String(decoding: buf.prefix(Int(n)), as: UTF8.self)
    return (path as NSString).lastPathComponent
}

// Our own players, and the audio daemon, are not "other" output.
let ttsPlayers: Set<String> = ["afplay", "audio-route", "coreaudiod"]

func otherOutputNames() -> [String] {
    var names: [String] = []
    for id in processObjects() {
        guard processRunningOutput(id), let pid = processPID(id) else { continue }
        let base = execBase(pid)
        if base.isEmpty || ttsPlayers.contains(base) { continue }
        let bundle = stringProp(id, kAudioProcessPropertyBundleID)
        let label = bundle.isEmpty ? base : "\(base) (\(bundle))"
        names.append(label)
    }
    return names
}

func othersCommand() -> Int32 {
    let names = otherOutputNames()
    if names.isEmpty {
        print("none")
    } else {
        print("busy\t\(names.joined(separator: ", "))")
    }
    return 0
}

func micCommand() -> Int32 {
    let busy = busyMics()
    if busy.isEmpty {
        print("idle")
    } else {
        print("busy\t\(busy.joined(separator: ", "))")
    }
    return 0
}

// While a line is playing, local speech (an already-open mic, usually the BRIO)
// and every other app's output (the Meet caller) pull TTS down. Silence in
// those streams does not. Our own player is excluded, so TTS does not duck itself.
let speechFloor: Float = 0.05
let farSpeechThreshold: Float = 0.015
let micSpeechThreshold: Float = 0.03
let speechHang: TimeInterval = 0.5

func absorbFloat(_ buffer: UnsafePointer<AudioBufferList>) -> (Float, Int) {
    let buffers = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: buffer))
    var acc = Float(0)
    var count = 0
    for buf in buffers {
        guard let data = buf.mData, buf.mNumberChannels > 0 else { continue }
        let sampleCount = Int(buf.mDataByteSize) / MemoryLayout<Float>.size
        if sampleCount <= 0 { continue }
        let samples = data.assumingMemoryBound(to: Float.self)
        for i in 0..<sampleCount {
            let s = samples[i]
            acc += s * s
        }
        count += sampleCount
    }
    return (acc, count)
}

func runningSpeechInput() -> AudioDeviceID? {
    let live = devices().filter { id in
        let name = stringProp(id, kAudioDevicePropertyDeviceNameCFString)
        if name.isEmpty || virtualInputs.contains(name) { return false }
        if streamCount(id, kAudioDevicePropertyScopeInput) == 0 { return false }
        return (u32Prop(id, kAudioDevicePropertyDeviceIsRunningSomewhere) ?? 0) != 0
    }
    return live.first { stringProp($0, kAudioDevicePropertyDeviceNameCFString) == "Logitech BRIO" } ?? live.first
}

final class SpeechGate: @unchecked Sendable {
    let lock = NSLock()
    var farSum: Float = 0
    var farN = 0
    var micSum: Float = 0
    var micN = 0
    var speechUntil = Date.distantPast
    var duckedMs = 0
    var tapID = AudioObjectID(kAudioObjectUnknown)
    var aggID = AudioObjectID(kAudioObjectUnknown)
    var tapProc: AudioDeviceIOProcID?
    var micProc: AudioDeviceIOProcID?
    var micDevice = AudioDeviceID(0)
    var meteringMic = false

    func addFar(_ buffer: UnsafePointer<AudioBufferList>) {
        let (acc, n) = absorbFloat(buffer)
        lock.lock()
        farSum += acc
        farN += n
        lock.unlock()
    }

    func addMic(_ buffer: UnsafePointer<AudioBufferList>) {
        let (acc, n) = absorbFloat(buffer)
        lock.lock()
        micSum += acc
        micN += n
        lock.unlock()
    }

    var speechActive = false

    func start(alsoExcluding extra: [AudioObjectID] = []) {
        let extraSet = Set(extra)
        let exclude: [AudioObjectID] = processObjects().compactMap { id in
            guard let pid = processPID(id) else { return nil }
            if pid == getpid() || ttsPlayers.contains(execBase(pid)) || extraSet.contains(id) {
                return id
            }
            return nil
        }
        let desc = CATapDescription(stereoGlobalTapButExcludeProcesses: exclude)
        desc.muteBehavior = CATapMuteBehavior.unmuted
        desc.isPrivate = true
        desc.name = "tts-speech-duck"
        var newTap = AudioObjectID(kAudioObjectUnknown)
        guard AudioHardwareCreateProcessTap(desc, &newTap) == noErr else { return }
        tapID = newTap
        let tapUID = stringProp(tapID, kAudioTapPropertyUID)
        let composition: [String: Any] = [
            kAudioAggregateDeviceNameKey: "tts-speech-duck",
            kAudioAggregateDeviceUIDKey: "tts-speech-\(UUID().uuidString)",
            kAudioAggregateDeviceIsPrivateKey: 1,
            kAudioAggregateDeviceTapListKey: [
                [kAudioSubTapUIDKey: tapUID],
            ],
        ]
        var newAgg = AudioObjectID(kAudioObjectUnknown)
        guard AudioHardwareCreateAggregateDevice(composition as CFDictionary, &newAgg) == noErr else {
            return
        }
        aggID = newAgg
        let ctx = Unmanaged.passUnretained(self).toOpaque()
        var proc: AudioDeviceIOProcID?
        let procErr = AudioDeviceCreateIOProcID(aggID, { _, _, inInput, _, _, _, client in
            guard let client else { return noErr }
            Unmanaged<SpeechGate>.fromOpaque(client).takeUnretainedValue().addFar(inInput)
            return noErr
        }, ctx, &proc)
        if procErr == noErr, let proc {
            tapProc = proc
            if AudioDeviceStart(aggID, proc) != noErr {
                AudioDeviceDestroyIOProcID(aggID, proc)
                tapProc = nil
            }
        }
        if let mic = runningSpeechInput() {
            micDevice = mic
            var micProcID: AudioDeviceIOProcID?
            let micErr = AudioDeviceCreateIOProcID(mic, { _, _, inInput, _, _, _, client in
                guard let client else { return noErr }
                Unmanaged<SpeechGate>.fromOpaque(client).takeUnretainedValue().addMic(inInput)
                return noErr
            }, ctx, &micProcID)
            if micErr == noErr, let micProcID, AudioDeviceStart(mic, micProcID) == noErr {
                micProc = micProcID
                meteringMic = true
            } else if let micProcID {
                AudioDeviceDestroyIOProcID(mic, micProcID)
            }
        }
    }

    func gain(resting: Float) -> Float {
        lock.lock()
        let farRMS = farN > 0 ? sqrt(farSum / Float(farN)) : 0
        let micRMS = micN > 0 ? sqrt(micSum / Float(micN)) : 0
        farSum = 0
        farN = 0
        micSum = 0
        micN = 0
        lock.unlock()
        if farRMS >= farSpeechThreshold || micRMS >= micSpeechThreshold {
            speechUntil = Date().addingTimeInterval(speechHang)
        }
        speechActive = Date() < speechUntil
        if speechActive {
            duckedMs += 30
            return min(resting, speechFloor)
        }
        return resting
    }

    func stop() {
        if let micProc {
            AudioDeviceStop(micDevice, micProc)
            AudioDeviceDestroyIOProcID(micDevice, micProc)
            self.micProc = nil
        }
        if let tapProc {
            AudioDeviceStop(aggID, tapProc)
            AudioDeviceDestroyIOProcID(aggID, tapProc)
            self.tapProc = nil
        }
        if aggID != kAudioObjectUnknown {
            AudioHardwareDestroyAggregateDevice(aggID)
            aggID = kAudioObjectUnknown
        }
        if tapID != kAudioObjectUnknown {
            AudioHardwareDestroyProcessTap(tapID)
            tapID = kAudioObjectUnknown
        }
        fputs(
            "speech-duck floor=\(speechFloor) ducked_ms=\(duckedMs) mic=\(meteringMic ? "on" : "off")\n",
            stderr
        )
    }
}

// Players that should sit under speech and under a TTS line.
// Browsers are included only while their audio process is not capturing a mic:
// Chrome mixes every tab into one process, so a Meet caller cannot be ducked
// without ducking YouTube in the same browser, and the caller wins.
let mediaDuckGain: Float = 0.2
let mediaSpeechFloor: Float = 0.05

let playerBundles: Set<String> = [
    "com.apple.Music",
    "com.apple.podcasts",
    "com.apple.TV",
    "com.apple.QuickTimePlayerX",
    "com.spotify.client",
    "com.colliderli.iina",
    "org.videolan.vlc",
    "io.mpv",
    "com.netflix.Netflix",
]

let browserBundles: Set<String> = [
    "com.google.Chrome",
    "com.google.Chrome.helper",
    "com.apple.Safari",
    "com.apple.WebKit.WebContent",
    "com.apple.WebKit.GPU",
    "org.mozilla.firefox",
    "company.thebrowser.Browser",
    "com.brave.Browser",
    "com.brave.Browser.helper",
    "com.microsoft.edgemac",
    "com.microsoft.edgemac.helper",
    "com.operasoftware.Opera",
    "org.chromium.Chromium",
    "org.chromium.Chromium.helper",
]

func mediaPlan() -> (duck: [AudioObjectID], protected: [String]) {
    let extra = Set(
        (ProcessInfo.processInfo.environment["AUDIO_ROUTE_MEDIA_EXTRA"] ?? "")
            .split(separator: ",")
            .map { String($0) }
            .filter { !$0.isEmpty }
    )
    var duck: [AudioObjectID] = []
    var protected: [String] = []
    var seenProtected = Set<String>()
    for id in processObjects() {
        guard processRunningOutput(id), let pid = processPID(id) else { continue }
        let base = execBase(pid)
        if base.isEmpty || ttsPlayers.contains(base) { continue }
        let bundle = stringProp(id, kAudioProcessPropertyBundleID)
        if browserBundles.contains(bundle) {
            if processRunningInput(id) {
                if seenProtected.insert(base).inserted {
                    protected.append(base)
                }
                continue
            }
            duck.append(id)
            continue
        }
        if playerBundles.contains(bundle) || extra.contains(base) {
            duck.append(id)
        }
    }
    return (duck, protected)
}

func mediaCommand() -> Int32 {
    let plan = mediaPlan()
    let ducked = plan.duck.map { id -> String in
        guard let pid = processPID(id) else { return "?" }
        return execBase(pid)
    }
    let duckText = ducked.isEmpty ? "none" : ducked.joined(separator: ", ")
    let protectedText = plan.protected.isEmpty ? "none" : plan.protected.joined(separator: ", ")
    print("duck\t\(duckText)\tprotected\t\(protectedText)")
    return 0
}

func deviceStreamFormat(_ device: AudioDeviceID, _ scope: AudioObjectPropertyScope) -> AudioStreamBasicDescription? {
    var addr = AudioObjectPropertyAddress(
        mSelector: kAudioDevicePropertyStreamFormat,
        mScope: scope,
        mElement: kAudioObjectPropertyElementMain)
    var asbd = AudioStreamBasicDescription()
    var size = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
    guard AudioObjectGetPropertyData(device, &addr, 0, nil, &size, &asbd) == noErr else { return nil }
    return asbd
}

// Original media is removed from the hardware mix for the length of the line
// and replayed through our engine at a lower gain. The tap is private, so it
// dies with this process if we crash and the player returns to full volume.
final class MediaDuck: @unchecked Sendable {
    let lock = NSLock()
    let cap = 65536
    var data: [Float]
    var readPos = 0
    var writePos = 0
    var capturedSum = Float(0)
    var capturedN = 0
    var tapID = AudioObjectID(kAudioObjectUnknown)
    var aggID = AudioObjectID(kAudioObjectUnknown)
    var tapProc: AudioDeviceIOProcID?
    var mixer: AVAudioMixerNode?
    var tappedNames: [String] = []
    var failed = false
    var skippedPermission = false
    var stopped = false

    init() {
        data = [Float](repeating: 0, count: 65536)
    }

    func storedPairsLocked() -> Int {
        let count = readPos <= writePos ? writePos - readPos : cap - readPos + writePos
        return count / 2
    }

    func writeInterleaved(_ samples: [Float]) {
        lock.lock()
        var sum = Float(0)
        for sample in samples {
            let next = (writePos + 1) % cap
            if next == readPos {
                readPos = (readPos + 2) % cap
            }
            data[writePos] = sample
            writePos = next
            sum += sample * sample
        }
        capturedSum += sum
        capturedN += samples.count
        lock.unlock()
    }

    func ingest(_ buffer: UnsafePointer<AudioBufferList>) {
        let buffers = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: buffer))
        var interleaved: [Float] = []
        interleaved.reserveCapacity(1024)
        if buffers.count >= 2,
           let left = buffers[0].mData,
           let right = buffers[1].mData {
            let n = min(
                Int(buffers[0].mDataByteSize) / MemoryLayout<Float>.size,
                Int(buffers[1].mDataByteSize) / MemoryLayout<Float>.size)
            let l = left.assumingMemoryBound(to: Float.self)
            let r = right.assumingMemoryBound(to: Float.self)
            for i in 0..<n {
                interleaved.append(l[i])
                interleaved.append(r[i])
            }
        } else if let first = buffers.first, let raw = first.mData {
            let n = Int(first.mDataByteSize) / MemoryLayout<Float>.size
            let samples = raw.assumingMemoryBound(to: Float.self)
            let channels = Int(first.mNumberChannels)
            if channels <= 1 {
                for i in 0..<n {
                    interleaved.append(samples[i])
                    interleaved.append(samples[i])
                }
            } else if n >= channels {
                let frames = n / channels
                for frame in 0..<frames {
                    interleaved.append(samples[frame * channels])
                    interleaved.append(samples[frame * channels + 1])
                }
            }
        }
        if !interleaved.isEmpty {
            writeInterleaved(interleaved)
        }
    }

    func render(into abl: UnsafeMutablePointer<AudioBufferList>, frames: Int) {
        let buffers = UnsafeMutableAudioBufferListPointer(abl)
        lock.lock()
        let pairs = min(frames, storedPairsLocked())
        if buffers.count >= 2, let left = buffers[0].mData, let right = buffers[1].mData {
            let l = left.assumingMemoryBound(to: Float.self)
            let r = right.assumingMemoryBound(to: Float.self)
            for i in 0..<pairs {
                l[i] = data[readPos]
                readPos = (readPos + 1) % cap
                r[i] = data[readPos]
                readPos = (readPos + 1) % cap
            }
            for i in pairs..<frames {
                l[i] = 0
                r[i] = 0
            }
        } else if let raw = buffers.first?.mData {
            let samples = raw.assumingMemoryBound(to: Float.self)
            let channels = max(Int(buffers[0].mNumberChannels), 1)
            for i in 0..<pairs {
                let left = data[readPos]
                readPos = (readPos + 1) % cap
                let right = data[readPos]
                readPos = (readPos + 1) % cap
                if channels == 1 {
                    samples[i] = (left + right) * 0.5
                } else {
                    samples[i * channels] = left
                    if channels > 1 { samples[i * channels + 1] = right }
                }
            }
            let total = frames * channels
            for i in pairs * channels..<total {
                samples[i] = 0
            }
        }
        lock.unlock()
    }

    func destroyTap() {
        if let tapProc {
            if aggID != kAudioObjectUnknown {
                AudioDeviceStop(aggID, tapProc)
                AudioDeviceDestroyIOProcID(aggID, tapProc)
            }
            self.tapProc = nil
        }
        if aggID != kAudioObjectUnknown {
            AudioHardwareDestroyAggregateDevice(aggID)
            aggID = kAudioObjectUnknown
        }
        if tapID != kAudioObjectUnknown {
            AudioHardwareDestroyProcessTap(tapID)
            tapID = kAudioObjectUnknown
        }
    }

    func attach(_ processes: [AudioObjectID], engine: AVAudioEngine) -> [AudioObjectID] {
        // A process tap returns silence until this binary has System Audio
        // Recording permission. Muting on a silent tap would cut YouTube and
        // put nothing back, so skip the tap entirely.
        guard CGPreflightScreenCaptureAccess() else {
            skippedPermission = !processes.isEmpty
            return []
        }
        guard !processes.isEmpty else { return [] }
        let desc = CATapDescription(stereoMixdownOfProcesses: processes)
        desc.muteBehavior = CATapMuteBehavior.muted
        desc.isPrivate = true
        desc.name = "tts-media-duck"
        var newTap = AudioObjectID(kAudioObjectUnknown)
        guard AudioHardwareCreateProcessTap(desc, &newTap) == noErr else {
            failed = true
            return []
        }
        tapID = newTap
        let tapUID = stringProp(tapID, kAudioTapPropertyUID)
        let composition: [String: Any] = [
            kAudioAggregateDeviceNameKey: "tts-media-duck",
            kAudioAggregateDeviceUIDKey: "tts-media-\(UUID().uuidString)",
            kAudioAggregateDeviceIsPrivateKey: 1,
            kAudioAggregateDeviceTapListKey: [
                [kAudioSubTapUIDKey: tapUID],
            ],
        ]
        var newAgg = AudioObjectID(kAudioObjectUnknown)
        guard AudioHardwareCreateAggregateDevice(composition as CFDictionary, &newAgg) == noErr else {
            failed = true
            destroyTap()
            return []
        }
        aggID = newAgg
        guard let asbd = deviceStreamFormat(aggID, kAudioDevicePropertyScopeInput)
            ?? deviceStreamFormat(aggID, kAudioDevicePropertyScopeOutput) else {
            failed = true
            destroyTap()
            return []
        }
        let isFloat = (asbd.mFormatFlags & kAudioFormatFlagIsFloat) != 0
        guard asbd.mFormatID == kAudioFormatLinearPCM, isFloat, asbd.mSampleRate > 0 else {
            fputs(
                "media-duck unsupported format rate=\(asbd.mSampleRate) ch=\(asbd.mChannelsPerFrame) flags=\(asbd.mFormatFlags)\n",
                stderr)
            failed = true
            destroyTap()
            return []
        }
        guard let format = AVAudioFormat(
            commonFormat: .pcmFormatFloat32,
            sampleRate: asbd.mSampleRate,
            channels: 2,
            interleaved: false) else {
            failed = true
            destroyTap()
            return []
        }
        let ctx = Unmanaged.passUnretained(self).toOpaque()
        var proc: AudioDeviceIOProcID?
        let procErr = AudioDeviceCreateIOProcID(aggID, { _, _, inInput, _, _, _, client in
            guard let client else { return noErr }
            Unmanaged<MediaDuck>.fromOpaque(client).takeUnretainedValue().ingest(inInput)
            return noErr
        }, ctx, &proc)
        guard procErr == noErr, let proc else {
            failed = true
            destroyTap()
            return []
        }
        tapProc = proc
        guard AudioDeviceStart(aggID, proc) == noErr else {
            failed = true
            destroyTap()
            return []
        }
        let source = AVAudioSourceNode(format: format) { _, _, frameCount, abl -> OSStatus in
            Unmanaged<MediaDuck>.fromOpaque(ctx).takeUnretainedValue().render(into: abl, frames: Int(frameCount))
            return noErr
        }
        let mediaMixer = AVAudioMixerNode()
        engine.attach(source)
        engine.attach(mediaMixer)
        engine.connect(source, to: mediaMixer, format: format)
        engine.connect(mediaMixer, to: engine.mainMixerNode, format: format)
        mediaMixer.outputVolume = mediaDuckGain
        mixer = mediaMixer
        tappedNames = processes.compactMap { id in
            guard let pid = processPID(id) else { return nil }
            let name = execBase(pid)
            return name.isEmpty ? nil : name
        }
        return processes
    }

    func setGain(_ gain: Float) {
        mixer?.outputVolume = gain
    }

    func stop(protected: [String]) {
        if stopped { return }
        stopped = true
        mixer?.outputVolume = 0
        destroyTap()
        let rms = capturedN > 0 ? sqrt(capturedSum / Float(capturedN)) : 0
        let names = tappedNames.isEmpty ? "none" : tappedNames.joined(separator: "|")
        let held = protected.isEmpty ? "none" : protected.joined(separator: "|")
        if skippedPermission {
            fputs("media-duck skipped permission=0 protected=\(held)\n", stderr)
            return
        }
        if !tappedNames.isEmpty || !protected.isEmpty || failed {
            fputs(
                "media-duck gain=\(mediaDuckGain) procs=\(names) protected=\(held) failed=\(failed ? 1 : 0) captured_rms=\(String(format: "%.5f", rms))\n",
                stderr)
        }
    }
}

func playCommand(_ args: [String]) -> Int32 {
    guard args.count == 5 else {
        fputs("usage: audio-route play <wav> <device> <volume>\n", stderr)
        return 2
    }
    let path = args[2]
    let deviceName = args[3]
    guard let volume = Float(args[4]), volume >= 0, volume <= 1 else {
        fputs("volume must be 0...1\n", stderr)
        return 2
    }
    guard let deviceID = outputDevice(matching: deviceName) else {
        fputs("no output device named \(deviceName)\n", stderr)
        return 3
    }
    let url = URL(fileURLWithPath: path)
    let file: AVAudioFile
    do {
        file = try AVAudioFile(forReading: url)
    } catch {
        fputs("open \(path): \(error)\n", stderr)
        return 4
    }

    let engine = AVAudioEngine()
    let player = AVAudioPlayerNode()
    let ttsMixer = AVAudioMixerNode()
    engine.attach(player)
    engine.attach(ttsMixer)
    engine.connect(player, to: ttsMixer, format: file.processingFormat)
    engine.connect(ttsMixer, to: engine.mainMixerNode, format: file.processingFormat)
    ttsMixer.outputVolume = volume
    engine.mainMixerNode.outputVolume = 1
    _ = engine.outputNode
    guard let audioUnit = engine.outputNode.audioUnit else {
        fputs("output unit unavailable\n", stderr)
        return 5
    }
    var id = deviceID
    let setErr = AudioUnitSetProperty(
        audioUnit,
        kAudioOutputUnitProperty_CurrentDevice,
        kAudioUnitScope_Global,
        0,
        &id,
        UInt32(MemoryLayout<AudioDeviceID>.size))
    if setErr != noErr {
        fputs("set output device failed: \(setErr)\n", stderr)
        return 6
    }
    var boundID = AudioDeviceID(0)
    var boundSize = UInt32(MemoryLayout<AudioDeviceID>.size)
    let getErr = AudioUnitGetProperty(
        audioUnit,
        kAudioOutputUnitProperty_CurrentDevice,
        kAudioUnitScope_Global,
        0,
        &boundID,
        &boundSize)
    if getErr != noErr || boundID != deviceID {
        let stuck = getErr == noErr ? stringProp(boundID, kAudioDevicePropertyDeviceNameCFString) : "unknown"
        fputs("output unit did not bind \(deviceName) (still \(stuck))\n", stderr)
        return 6
    }
    let boundName = stringProp(boundID, kAudioDevicePropertyDeviceNameCFString)
    let boundUID = stringProp(boundID, kAudioDevicePropertyDeviceUID)
    print("bound\t\(boundName)\t\(boundUID)")

    let plan = mediaPlan()
    let media = MediaDuck()
    let tapped = media.attach(plan.duck, engine: engine)
    defer { media.stop(protected: plan.protected) }

    let gate = SpeechGate()
    defer { gate.stop() }
    gate.start(alsoExcluding: tapped)

    let sampleRate = file.processingFormat.sampleRate
    let fileSeconds = sampleRate > 0 ? Double(file.length) / sampleRate : 0
    // The plain scheduleFile completion fires when the node has consumed the
    // buffer. On this host that is well before the device finishes, and
    // stopping there chops the end of the line. dataPlayedBack waits until
    // the device has played it; the wall-clock bounds keep an early or
    // missing callback from cutting the line or holding the speaker.
    do {
        try engine.start()
    } catch {
        fputs("engine start: \(error)\n", stderr)
        return 7
    }
    player.play()
    let started = Date()
    let earliestStop = started.addingTimeInterval(fileSeconds)
    let latestStop = started.addingTimeInterval(fileSeconds + 0.5)
    let deadline = started.addingTimeInterval(120)
    let sem = DispatchSemaphore(value: 0)
    player.scheduleFile(file, at: nil, completionCallbackType: .dataPlayedBack) { _ in
        sem.signal()
    }
    var playedBack = false
    while Date() < deadline {
        if !playedBack {
            if sem.wait(timeout: .now() + 0.03) == .success {
                playedBack = true
            }
        } else {
            Thread.sleep(forTimeInterval: 0.03)
        }
        let ttsGain = gate.gain(resting: volume)
        ttsMixer.outputVolume = ttsGain
        media.setGain(gate.speechActive ? mediaSpeechFloor : min(mediaDuckGain, max(ttsGain * 0.25, mediaSpeechFloor)))
        if playedBack && Date() >= earliestStop { break }
        if Date() >= latestStop { break }
    }
    if Date() >= deadline {
        fputs("playback timed out\n", stderr)
        player.stop()
        engine.stop()
        return 8
    }
    let latency = player.outputPresentationLatency
        + ttsMixer.outputPresentationLatency
        + engine.outputNode.presentationLatency
    Thread.sleep(forTimeInterval: min(0.08, max(latency, 0.04)))
    player.stop()
    engine.stop()
    return 0
}

let args = CommandLine.arguments
guard args.count >= 2 else {
    fputs("usage: audio-route mic | others | media | play <wav> <device> <volume>\n", stderr)
    exit(2)
}

switch args[1] {
case "mic":
    exit(micCommand())
case "others":
    exit(othersCommand())
case "media":
    exit(mediaCommand())
case "permit":
    let granted = CGRequestScreenCaptureAccess()
    print(granted ? "granted" : "denied")
    exit(granted ? 0 : 1)
case "play":
    exit(playCommand(args))
default:
    fputs("unknown command \(args[1])\n", stderr)
    exit(2)
}
