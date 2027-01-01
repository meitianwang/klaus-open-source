#import <CoreAudio/CoreAudio.h>
#import <AudioToolbox/AudioToolbox.h>
#import <WebRTC/WebRTC.h>
#import <stdatomic.h>
#import <signal.h>
#import <mach/mach_time.h>
#import <unistd.h>
#import <dlfcn.h>

// Panel-only helpers never start the RTC runtime. Resolve the adjacent signed
// library on the first media request, then keep the Objective-C classes loaded.
#ifdef KLAUS_EMBEDDED_VOICE
#define PeerClass(type) NSClassFromString(@#type)
#else
#define PeerClass(type) type
#endif

// The macOS SDK exposes the injectable device initializer but only forward
// declares its device protocol. These selectors use mono interleaved S16 PCM.
typedef OSStatus (^Playout)(AudioUnitRenderActionFlags *, const AudioTimeStamp *, NSInteger, UInt32, AudioBufferList *);
typedef OSStatus (^Record)(AudioUnitRenderActionFlags *, const AudioTimeStamp *, NSInteger, UInt32, const AudioBufferList *, void *, id);
@protocol DeviceCallbacks <NSObject>
@property(readonly) Record deliverRecordedData;
@property(readonly) Playout getPlayoutData;
@end

@interface VoiceEvents : NSObject
@property(nonatomic, copy) NSString *channelID;
- (void)emit:(NSDictionary *)event;
- (void)fail:(NSString *)message;
@end

static FILE *VoiceOutputStream;
@implementation VoiceEvents
- (void)emit:(NSDictionary *)event {
    FILE *stream = VoiceOutputStream;
    if (!stream) return;
    NSDictionary *row = self.channelID ? @{@"id": self.channelID, @"event": event} : event;
    NSData *json = [NSJSONSerialization dataWithJSONObject:row options:0 error:nil];
    if (!json) return;
    flockfile(stream);
    fwrite(json.bytes, 1, json.length, stream);
    fputc('\n', stream);
    fflush(stream);
    funlockfile(stream);
}
- (void)fail:(NSString *)message {
    [self emit:@{@"type": @"error", @"message": message ?: @"Audio device failed"}];
}
@end

// Each ring has one producer and one consumer. Do not allocate, perform IPC,
// or enter the network stack on the Core Audio render threads.
enum { Rate = 48000, Packet = Rate / 100, Capacity = Rate / 4, PlayoutPackets = 4 };
typedef struct {
    _Atomic uint64_t read, written, overflow, missing;
    _Atomic uint64_t discardThrough, nonSilentFrames;
    int16_t data[Capacity];
} AudioRing;

static void Push(AudioRing *ring, const int16_t *data, size_t count) {
    uint64_t offset = atomic_load_explicit(&ring->written, memory_order_relaxed);
    if (offset + count > atomic_load_explicit(&ring->read, memory_order_acquire) + Capacity) {
        atomic_fetch_add(&ring->overflow, count);
        return;
    }
    for (size_t i = 0; i < count; ++i) ring->data[(offset+i) % Capacity] = data[i];
    atomic_store_explicit(&ring->written, offset+count, memory_order_release);
}

// A 512-frame callback at 44.1 kHz consumes more than a 10 ms packet.
// Cover that boundary plus two missed ticks without unbounded catch-up.
static unsigned PacketsNeeded(AudioRing *ring) {
    uint64_t queued = atomic_load(&ring->written) - atomic_load(&ring->read);
    return queued >= PlayoutPackets * Packet ? 0 : (unsigned)(PlayoutPackets - queued / Packet);
}

static size_t Pop(AudioRing *ring, int16_t *data, size_t count) {
    uint64_t offset = atomic_load_explicit(&ring->read, memory_order_relaxed);
    size_t available = atomic_load_explicit(&ring->written, memory_order_acquire) - offset;
    size_t taken = MIN(count, available);
    for (size_t i = 0; i < taken; ++i) data[i] = ring->data[(offset+i) % Capacity];
    atomic_store_explicit(&ring->read, offset+taken, memory_order_release);
    return taken;
}

// Each route owns one IOProc. Core Audio supplies native-endian Float32 in
// device time. Only the first microphone channel and stereo pair are used.
typedef struct {
    AudioDeviceID device;
    AudioDeviceIOProcID proc;
    AudioRing *ring;
    _Atomic bool *silenced;
    _Atomic uint64_t lastIO;
    double step, phase;
    float previous;
} DeviceRoute;

static OSStatus Capture(AudioDeviceID __unused device, const AudioTimeStamp * __unused now, const AudioBufferList *input,
                        const AudioTimeStamp * __unused inputTime, AudioBufferList *output, const AudioTimeStamp * __unused outputTime, void *context) {
    (void)output;
    DeviceRoute *route = context;
    if (!input || !input->mNumberBuffers) return noErr;
    const AudioBuffer *buffer = &input->mBuffers[0];
    const float *pcm = buffer->mData;
    UInt32 stride = buffer->mNumberChannels;
    if (!pcm || !stride) return noErr;
    atomic_store(&route->lastIO, mach_absolute_time());
    if (atomic_load(route->silenced)) {
        route->phase = 0;
        return noErr;
    }
    UInt32 frames = buffer->mDataByteSize / (sizeof(float) * stride);
    int16_t chunk[Packet];
    size_t n = 0;
    if (!frames) return noErr;
    // Interpolate across HAL buffer boundaries without repeating the tail.
    while (route->phase + 1 < frames || (route->phase < frames && route->phase == floor(route->phase))) {
        int i = (int)floor(route->phase);
        float sample = i < 0 ? route->previous : pcm[i * stride];
        if (route->phase > i) sample += (pcm[(i+1) * stride] - sample) * (route->phase - i);
        chunk[n++] = (int16_t)(fminf(1, fmaxf(-1, sample)) * 32767);
        route->phase += route->step;
        if (n == Packet) { Push(route->ring, chunk, n); n = 0; }
    }
    if (n) Push(route->ring, chunk, n);
    route->previous = pcm[(frames - 1) * stride];
    route->phase -= frames;
    return noErr;
}

static OSStatus Render(AudioDeviceID __unused device, const AudioTimeStamp * __unused now, const AudioBufferList *input,
                       const AudioTimeStamp * __unused inputTime, AudioBufferList *output, const AudioTimeStamp * __unused outputTime, void *context) {
    DeviceRoute *route = context;
    (void)input;
    if (!output || !output->mNumberBuffers || !output->mBuffers[0].mNumberChannels) return noErr;
    atomic_store(&route->lastIO, mach_absolute_time());
    BOOL silent = atomic_load(route->silenced);
    UInt32 frames = output->mBuffers[0].mDataByteSize / (sizeof(float) * output->mBuffers[0].mNumberChannels);
    AudioRing *ring = route->ring;
    uint64_t cursor = atomic_load_explicit(&ring->read, memory_order_relaxed);
    uint64_t end = atomic_load_explicit(&ring->written, memory_order_acquire);
    uint64_t discard = atomic_load(&ring->discardThrough);
    UInt32 missing = 0, nonSilent = 0;
    for (UInt32 i = 0; i < frames; ++i) {
        float sample = 0;
        if (cursor < end) {
            if (!silent && cursor >= discard) {
                float first = ring->data[cursor % Capacity];
                float next = cursor + 1 < end ? ring->data[(cursor + 1) % Capacity] : first;
                sample = (first + (next - first) * route->phase) / 32768.f;
            }
            route->phase += route->step;
            uint64_t advance = (uint64_t)route->phase;
            route->phase -= advance;
            cursor = MIN(end, cursor + advance);
        } else if (!silent) {
            missing++;
        }
        if (sample != 0) ++nonSilent;
        UInt32 channels = 0;
        for (UInt32 b = 0; b < output->mNumberBuffers && channels < 2; ++b) {
            AudioBuffer buffer = output->mBuffers[b];
            if (!buffer.mData || buffer.mDataByteSize / sizeof(float) < (i+1) * buffer.mNumberChannels) continue;
            for (UInt32 c = 0; c < buffer.mNumberChannels && channels < 2; ++c, ++channels)
                ((float *)buffer.mData)[i * buffer.mNumberChannels + c] = sample;
        }
    }
    atomic_store_explicit(&ring->read, cursor, memory_order_release);
    if (missing) atomic_fetch_add(&ring->missing, missing);
    if (nonSilent) atomic_fetch_add(&ring->nonSilentFrames, nonSilent);
    return noErr;
}

static void CloseRoute(DeviceRoute *route) {
    if (!route->proc) return;
    AudioDeviceStop(route->device, route->proc);
    AudioDeviceDestroyIOProcID(route->device, route->proc);
    route->proc = NULL;
}

static BOOL DefaultRoute(BOOL recording, AudioDeviceID *device, double *step) {
    AudioObjectPropertyAddress property = {recording ? kAudioHardwarePropertyDefaultInputDevice : kAudioHardwarePropertyDefaultOutputDevice,
                                           kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain};
    UInt32 size = sizeof(*device);
    if (AudioObjectGetPropertyData(kAudioObjectSystemObject, &property, 0, NULL, &size, device) || !*device) return NO;
    property.mSelector = kAudioDevicePropertyStreamFormat;
    property.mScope = recording ? kAudioObjectPropertyScopeInput : kAudioObjectPropertyScopeOutput;
    AudioStreamBasicDescription format = {0};
    size = sizeof(format);
    if (AudioObjectGetPropertyData(*device, &property, 0, NULL, &size, &format) ||
        format.mFormatID != kAudioFormatLinearPCM || !(format.mFormatFlags & kAudioFormatFlagIsFloat) ||
        format.mBitsPerChannel != 32 || !format.mChannelsPerFrame || !(format.mSampleRate >= 8000 && format.mSampleRate <= 384000)) return NO;
    *step = recording ? format.mSampleRate / Rate : Rate / format.mSampleRate;
    return YES;
}

static BOOL OpenRoute(DeviceRoute *route, BOOL recording, AudioRing *ring, _Atomic bool *silenced) {
    AudioDeviceID device;
    double step;
    if (!DefaultRoute(recording, &device, &step)) return NO;
    if (route->proc && route->device == device && route->step == step) return YES;
    CloseRoute(route);
    atomic_store(&ring->read, atomic_load(&ring->written));
    route->device = device;
    route->step = step;
    route->previous = 0;
    route->ring = ring;
    route->silenced = silenced;
    route->phase = 0;
    if (!recording) {
        const int16_t prefill[Packet * PlayoutPackets] = {0};
        Push(ring, prefill, Packet * PlayoutPackets);
    }
    atomic_store(&route->lastIO, mach_absolute_time());
    if (AudioDeviceCreateIOProcID(route->device, recording ? Capture : Render, route, &route->proc)) return NO;
    if (AudioDeviceStart(route->device, route->proc)) {
        CloseRoute(route);
        return NO;
    }
    return YES;
}

// WebRTC cancels echo inside its send pipeline. Local level detection and
// socket PCM do not pass through that pipeline. Remove highly correlated
// playout from those copies only, never from the samples sent to AEC3.
enum { History = 18 * Packet };
typedef struct {
    int16_t samples[History];
    unsigned remaining;
} RenderHistory;

static void FilterMonitor(RenderHistory *history, const int16_t *played, int16_t *input) {
    for (int i = 0; i < Packet; i++) {
        if (abs(played[i]) > 96) { history->remaining = History / Packet; break; }
    }
    if (!history->remaining) return;
    int16_t *samples = history->samples;
    memmove(samples, samples + Packet, (History - Packet) * sizeof(*samples));
    memcpy(samples + History - Packet, played, Packet * sizeof(*samples));
    if (--history->remaining == 0) {
        memset(samples, 0, sizeof(history->samples));
        return;
    }

    // Search 0–170 ms at voice bandwidth, then fit the strongest echo at
    // full rate. Leave unrelated near-end speech intact during double talk.
    double inputPower = 0;
    for (int i = 0; i < Packet; i += 6) inputPower += input[i] * input[i];
    if (!inputPower) return;
    double best = inputPower * .50;
    int offset = -1;
    for (int j = 0; j <= History - Packet; j += 6) {
        double cross = 0, power = 0;
        for (int i = 0; i < Packet; i += 6) {
            double sample = samples[j+i];
            cross += sample * input[i];
            power += sample * sample;
        }
        if (power > 0 && cross * cross > best * power) {
            best = cross * cross / power;
            offset = j;
        }
    }
    if (offset < 0) return;
    const int16_t *reference = samples + offset;
    double cross = 0, power = 0;
    for (int i = 0; i < Packet; i++) {
        cross += reference[i] * input[i];
        power += reference[i] * reference[i];
    }
    double gain = cross / power;
    if (fabs(gain) > 1.5) return;
    for (int i = 0; i < Packet; i++) {
        input[i] = (int16_t)fmax(-32768, fmin(32767, input[i] - gain * reference[i]));
    }
}

typedef struct {
    AudioRing speaker;
    DeviceRoute route;
    RenderHistory history;
    int16_t lastRemote;
} VoiceOutput;

// This device captures only the microphone. Display capture never supplies audio.
@interface VoiceAudioDevice : VoiceEvents {
    AudioRing _capture;
    _Atomic bool _silent;
    _Atomic bool _muted;
    DeviceRoute _input;
    VoiceOutput *_playback;
    uint64_t _outputStarts, _pulls;
    uint64_t _clock, _nextRouteCheck, _nextReport, _catchUp, _clipped;
    BOOL _capturePrimed;
}
@property(atomic, strong) id<DeviceCallbacks> callbacks;
@property(atomic) BOOL isRecording, isPlaying, isRecordingInitialized, isPlayoutInitialized;
@property(nonatomic, strong) NSMutableData *remote;
@property(nonatomic, strong) NSMutableData *injectedInput;
@property(nonatomic, strong) NSMutableData *uplink;
@property(nonatomic, strong) NSMutableData *downlink;
@property(nonatomic) BOOL socketAudio;
@property(nonatomic, strong) NSTimer *timer;
@property(nonatomic, weak) RTCPeerConnection *connection;
@end

@implementation VoiceAudioDevice
- (double)deviceInputSampleRate { return Rate; }
- (double)deviceOutputSampleRate { return Rate; }
- (double)inputIOBufferDuration { return .01; }
- (double)outputIOBufferDuration { return .01; }
// Include the nominal software queue depths in the RTC delay estimate.
- (double)inputLatency { return 3.0 * Packet / Rate; }
- (double)outputLatency { return (double)PlayoutPackets * Packet / Rate; }
- (NSInteger)inputNumberOfChannels { return 1; }
- (NSInteger)outputNumberOfChannels { return 1; }
- (BOOL)isInitialized { return self.callbacks != nil; }
- (BOOL)initializeWithDelegate:(id<DeviceCallbacks>)delegate { self.callbacks = delegate; return YES; }
- (BOOL)initializePlayout { self.isPlayoutInitialized = YES; return YES; }
- (BOOL)initializeRecording { self.isRecordingInitialized = YES; return YES; }
- (BOOL)startPlayout { self.isPlaying = YES; return YES; }
- (BOOL)startRecording { self.isRecording = YES; return YES; }
- (BOOL)stopPlayout { self.isPlaying = NO; return YES; }
- (BOOL)stopRecording { self.isRecording = NO; return YES; }
- (BOOL)terminateDevice {
    self.isPlaying = self.isRecording = NO;
    self.isRecordingInitialized = self.isPlayoutInitialized = NO;
    self.callbacks = nil;
    return YES;
}

- (void)setMuted:(BOOL)muted {
    if (atomic_exchange(&_muted, muted) == muted) return;
    // Discard older mic samples across both edges of a mute transition.
    atomic_store(&_capture.read, atomic_load(&_capture.written));
    _capturePrimed = NO;
    self.uplink.length = 0;
}
- (void)releasePlayback {
    if (!_playback) return;
    CloseRoute(&_playback->route);
    free(_playback);
    _playback = NULL;
    self.remote = nil;
    self.downlink = nil;
}

- (BOOL)enablePlayback {
    if (!_playback) {
        _playback = calloc(1, sizeof(VoiceOutput));
        if (!_playback) return NO;
        if (self.socketAudio) self.remote = [NSMutableData data];
        else self.downlink = [NSMutableData data];
        ++_outputStarts;
    }
    return OpenRoute(&_playback->route, NO, &_playback->speaker, &_silent);
}

- (void)silence:(BOOL)silent {
    atomic_store(&_silent, silent);
    if (silent) [self releasePlayback];
    else if (self.timer && ![self enablePlayback]) {
        [self releasePlayback];
        [self fail:@"Audio output is unavailable"];
    }
    for (RTCRtpReceiver *receiver in self.connection.receivers) {
        if ([receiver.track.kind isEqualToString:@"audio"]) receiver.track.isEnabled = !silent;
    }
}

- (void)appendRemote:(NSString *)encoded {
    if (!_playback) return;
    NSData *chunk = [[NSData alloc] initWithBase64EncodedString:encoded options:0];
    if (!chunk.length || chunk.length % 2 || atomic_load(&_silent)) return;
    if (self.remote.length + chunk.length > 24000 * 2 * 30) { [self fail:@"Playback queue overflow"]; return; }
    [self.remote appendData:chunk];
}

- (void)appendInjectedInput:(NSString *)encoded {
    if (![encoded isKindOfClass:NSString.class]) return;
    NSData *chunk = [[NSData alloc] initWithBase64EncodedString:encoded options:0];
    if (!chunk.length || chunk.length % 2) return;
    if (!self.injectedInput) self.injectedInput = [NSMutableData data];
    if (self.injectedInput.length + chunk.length > Rate * 2 * 30) { [self fail:@"Capture queue overflow"]; return; }
    [self.injectedInput appendData:chunk];
}

- (void)emitAudio:(NSMutableData *)data direction:(NSString *)direction {
    if (data.length < (self.socketAudio ? 1600 : 4800)) return;
    [self emit:@{@"type": @"audio", @"direction": direction, @"audio": [data base64EncodedStringWithOptions:0]}];
    data.length = 0;
}

- (void)tick {
    int16_t input[Packet] = {0}, output[Packet] = {0};
    AudioTimeStamp time = {.mSampleTime = _clock, .mHostTime = mach_absolute_time(),
                           .mFlags = kAudioTimeStampSampleTimeValid | kAudioTimeStampHostTimeValid};
    _clock += Packet;
    AudioUnitRenderActionFlags flags = 0;
    AudioBufferList buffer = {1, {{1, sizeof(input), input}}};
    id<DeviceCallbacks> callbacks = self.callbacks;
    BOOL muted = atomic_load(&_muted);
    if (!muted) {
        // Retain a partial microphone packet for the next pull instead of
        // inserting holes at every non-integral HAL callback boundary.
        uint64_t available = atomic_load(&_capture.written) - atomic_load(&_capture.read);
        if (available >= Packet * 3) _capturePrimed = YES;
        if (_capturePrimed && available >= Packet) Pop(&_capture, input, Packet);
        else if (_capturePrimed) {
            atomic_fetch_add(&_capture.missing, Packet);
            _capturePrimed = NO;
        }
        if (self.injectedInput.length > 0) {
            NSUInteger take = MIN(self.injectedInput.length, sizeof(input));
            memset(input, 0, sizeof(input));
            memcpy(input, self.injectedInput.bytes, take);
            [self.injectedInput replaceBytesInRange:NSMakeRange(0, take) withBytes:NULL length:0];
        }
    }
    if (self.socketAudio && _playback) {
        NSUInteger bytes = MIN(self.remote.length, Packet);
        const int16_t *pcm = self.remote.bytes;
        for (NSUInteger i = 0; i < bytes/2; ++i) {
            output[i*2] = (_playback->lastRemote + pcm[i]) / 2;
            output[i*2+1] = _playback->lastRemote = pcm[i];
        }
        if (bytes < Packet) _playback->lastRemote = 0;
        if (bytes) [self.remote replaceBytesInRange:NSMakeRange(0,bytes) withBytes:NULL length:0];
    } else if (!self.socketAudio && callbacks) {
        // Pull every 10 ms through the RTC device delegate. This feeds the
        // render side of the echo canceller before the corresponding capture.
        if (_playback && self.isPlaying) {
            ++_pulls;
            buffer.mBuffers[0].mData = output;
            if (callbacks.getPlayoutData(&flags, &time, 0, Packet, &buffer)) memset(output, 0, sizeof(output));
        }
        if (self.isRecording) {
            flags = 0;
            // The delegate consumes Packet int16 samples per callback. Keep
            // the device format and buffer mono so every 10 ms reaches RTP.
            buffer.mBuffers[0] = (AudioBuffer){1, sizeof(input), input};
            callbacks.deliverRecordedData(&flags, &time, 1, Packet, &buffer, NULL, nil);
        }
    }
    if (_playback) {
        for (int i = 0; i < Packet; ++i) {
            if (output[i] == INT16_MAX || output[i] == INT16_MIN) ++_clipped;
        }
        Push(&_playback->speaker, output, Packet);
        FilterMonitor(&_playback->history, output, input);
        [self.downlink appendBytes:output length:sizeof(output)];
    }
    if (!self.socketAudio) {
        [self.uplink appendBytes:input length:sizeof(input)];
    } else if (!muted) {
        // The socket provider accepts 16 kHz uplink and returns 24 kHz mono.
        int16_t reduced[Packet / 3];
        for (int i = 0; i < Packet; i += 3) reduced[i/3] = (input[i]+input[i+1]+input[i+2])/3;
        [self.uplink appendBytes:reduced length:sizeof(reduced)];
    }
    [self emitAudio:self.uplink direction:@"uplink"];
    if (_playback) [self emitAudio:self.downlink direction:@"downlink"];
}

- (void)reportAudio {
    [self emit:@{@"type": @"audioStats", @"inputHz": @(round(_input.step * Rate)), @"outputHz": @(_playback ? round(Rate / _playback->route.step) : 0),
           @"rtcInputChannels": @(self.inputNumberOfChannels), @"rtcOutputChannels": @(self.outputNumberOfChannels),
           @"outputStarts": @(_outputStarts), @"playoutPulls": @(_pulls), @"playbackAllocated": _playback ? @YES : @NO,
           @"samples": @(_clock), @"clipped": @(_clipped), @"catchUpPackets": @(_catchUp),
           @"renderedNonSilent": @(_playback ? atomic_load(&_playback->speaker.nonSilentFrames) : 0),
           @"outputMissing": @(_playback ? atomic_load(&_playback->speaker.missing) : 0), @"outputDropped": @(_playback ? atomic_load(&_playback->speaker.overflow) : 0),
           @"inputMissing": @(atomic_load(&_capture.missing)), @"inputDropped": @(atomic_load(&_capture.overflow))}];
    [self.connection statisticsWithCompletionHandler:^(RTCStatisticsReport *report) {
        for (RTCStatistics *row in report.statistics.allValues) {
            if (![row.values[@"kind"] isEqual:@"audio"]) continue;
            if ([row.type isEqual:@"outbound-rtp"]) {
                NSObject *sent = row.values[@"packetsSent"], *delay = row.values[@"totalPacketSendDelay"];
                if ([sent isKindOfClass:NSNumber.class] && [delay isKindOfClass:NSNumber.class]) {
                    [self emit:@{@"type": @"audioStats", @"packetsSent": sent, @"totalPacketSendDelay": delay}];
                }
                continue;
            }
            if (![row.type isEqual:@"remote-inbound-rtp"] && ![row.type isEqual:@"inbound-rtp"]) continue;
            NSMutableDictionary *metrics = [@{@"type": @"audioStats"} mutableCopy];
            for (NSString *key in @[@"roundTripTime", @"packetsLost", @"packetsReceived", @"jitter", @"concealedSamples", @"jitterBufferDelay", @"jitterBufferEmittedCount"]) {
                if ([row.values[key] isKindOfClass:NSNumber.class]) metrics[key] = row.values[key];
            }
            if (metrics.count > 1) [self emit:metrics];
        }
    }];
}

- (BOOL)ensureRoutes {
    // Starting the mic can block for more than the entire playout buffer.
    // Arm it first so the speaker clock starts just before the pump.
    return OpenRoute(&_input, YES, &_capture, &_muted)
        && (atomic_load(&_silent) || [self enablePlayback]);
}

- (BOOL)start:(BOOL)socketAudio {
    if (self.timer || (!socketAudio && !self.callbacks)) return NO;
    self.socketAudio = socketAudio;
    self.uplink = [NSMutableData data];
    if (![self ensureRoutes]) {
        [self stop];
        return NO;
    }
    _nextReport = 5 * Rate;
    _nextRouteCheck = Rate;
    mach_timebase_info_data_t scale;
    mach_timebase_info(&scale);
    uint64_t timeout = 3ULL * NSEC_PER_SEC * scale.denom / scale.numer;
    __weak VoiceAudioDevice *weak = self;
    self.timer = [NSTimer timerWithTimeInterval:.01 repeats:YES block:^(NSTimer *timer) {
        @autoreleasepool {
            VoiceAudioDevice *mixer = weak;
            if (!mixer) { [timer invalidate]; return; }
            uint64_t lastIO = atomic_load(&mixer->_input.lastIO);
            if (mixer->_playback) lastIO = MIN(lastIO, atomic_load(&mixer->_playback->route.lastIO));
            BOOL checkRoutes = mixer->_clock >= mixer->_nextRouteCheck;
            if (checkRoutes) mixer->_nextRouteCheck += Rate;
            if (mach_absolute_time() > lastIO + timeout || (checkRoutes && ![mixer ensureRoutes])) {
                [mixer stop];
                [mixer fail:@"Audio device stopped"];
                return;
            }
            // Without an output device the input queue owns the clock.
            uint64_t available = atomic_load(&mixer->_capture.written) - atomic_load(&mixer->_capture.read);
            unsigned packets = mixer->_playback ? PacketsNeeded(&mixer->_playback->speaker)
                : atomic_load(&mixer->_muted) ? 1 : (unsigned)MIN(4, available / Packet);
            if (!mixer->_playback && !mixer->_capturePrimed && packets < 3 && !atomic_load(&mixer->_muted)) return;
            if (packets > 1) mixer->_catchUp += packets - 1;
            for (unsigned i = 0; i < packets; ++i) [mixer tick];
            if (mixer->_clock >= mixer->_nextReport) {
                mixer->_nextReport += 5 * Rate;
                [mixer reportAudio];
            }
        }
    }];
    // A contextual menu runs the main loop in event-tracking mode.
    [NSRunLoop.currentRunLoop addTimer:self.timer forMode:NSRunLoopCommonModes];
    return YES;
}
- (void)stop {
    [self.timer invalidate];
    self.timer = nil;
    self.injectedInput = nil;
    CloseRoute(&_input);
    [self releasePlayback];
}
@end

@interface VoicePeer : VoiceEvents <RTCPeerConnectionDelegate, RTCDataChannelDelegate>
@property(nonatomic, strong) VoiceAudioDevice *mixer;
@property(nonatomic, strong) RTCPeerConnectionFactory *factory;
@property(nonatomic, strong) RTCPeerConnection *peer;
@property(nonatomic, strong) RTCDataChannel *channel;
@property(nonatomic, strong) RTCAudioTrack *track;
@property(nonatomic) BOOL offered;
@property(nonatomic, strong) RTCRtpSender *audioSender;
@property(nonatomic, strong) RTCVideoSource *screen;
@property(nonatomic, strong) RTCVideoCapturer *capturer;
@end

@implementation VoicePeer
- (void)publishOffer {
    if (self.offered || !self.peer.localDescription.sdp.length) return;
    self.offered = YES;
    [self emit:@{@"type": @"offer", @"sdp": self.peer.localDescription.sdp}];
}
- (void)createMicrophoneTrack {
    // The device delivers raw microphone PCM and pulls the reverse stream
    // through getPlayoutData. Apply software processing once, before encoding.
    RTCMediaConstraints *processing = [[PeerClass(RTCMediaConstraints) alloc] initWithMandatoryConstraints:nil optionalConstraints:@{
        @"googEchoCancellation": @"true", @"googNoiseSuppression": @"true", @"googAutoGainControl": @"true"
    }];
    self.track = [self.factory audioTrackWithSource:[self.factory audioSourceWithConstraints:processing] trackId:@"voice"];
    self.track.isEnabled = NO;
}
- (void)prepare:(BOOL)screen {
    if (self.peer) return;
    id<RTCVideoEncoderFactory> encoder = screen ? [PeerClass(RTCVideoEncoderFactoryH264) new] : nil;
    self.factory = [[PeerClass(RTCPeerConnectionFactory) alloc] initWithEncoderFactory:encoder decoderFactory:screen ? [PeerClass(RTCVideoDecoderFactoryH264) new] : nil audioDevice:(id)self.mixer];
    RTCConfiguration *config = [PeerClass(RTCConfiguration) new];
    config.sdpSemantics = RTCSdpSemanticsUnifiedPlan;
    RTCMediaConstraints *constraints = [[PeerClass(RTCMediaConstraints) alloc] initWithMandatoryConstraints:nil optionalConstraints:nil];
    self.peer = [self.factory peerConnectionWithConfiguration:config constraints:constraints delegate:self];
    self.mixer.connection = self.peer;
    RTCDataChannelConfiguration *data = [PeerClass(RTCDataChannelConfiguration) new];
    if (screen) {
        // A disabled audio track still generates RTP. Attach only on explicit mic use;
        // keep the transceiver in default sendrecv direction for SDP compatibility while
        // local playback stays silenced unless explicitly enabled.
        self.audioSender = [self.peer addTransceiverOfType:RTCRtpMediaTypeAudio].sender;
        self.screen = [self.factory videoSourceForScreenCast:YES];
        self.capturer = [[PeerClass(RTCVideoCapturer) alloc] initWithDelegate:self.screen];
        RTCVideoTrack *video = [self.factory videoTrackWithSource:self.screen trackId:@"display"];
        if (!self.audioSender || ![self.peer addTrack:video streamIds:@[@"companion"]]) {
            [self fail:@"Screen transport unavailable"];
            return;
        }
        data.isNegotiated = YES;
        data.channelId = 0;
    } else {
        [self createMicrophoneTrack];
        if (!self.track) { [self fail:@"Native audio track unavailable"]; return; }
        [self.peer addTrack:self.track streamIds:@[@"companion"]];
    }
    self.channel = [self.peer dataChannelForLabel:screen ? @"" : @"oai-events" configuration:data];
    self.channel.delegate = self;
    if (!self.channel || !self.mixer.isInitialized) { [self fail:@"Native audio device unavailable"]; return; }
    __weak VoicePeer *weak = self;
    [self.peer offerForConstraints:constraints completionHandler:^(RTCSessionDescription *offer, NSError *error) {
        if (error || !offer) { [weak fail:@"Cannot prepare audio offer"]; return; }
        [weak.peer setLocalDescription:offer completionHandler:^(NSError *failure) {
            if (failure) { [weak fail:@"Cannot set audio offer"]; return; }
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 350*NSEC_PER_MSEC), dispatch_get_main_queue(), ^{ [weak publishOffer]; });
        }];
    }];
}
#ifdef KLAUS_EMBEDDED_VOICE
// A static display may yield just one source frame, even when the encoder
// drops it during startup. Prime the codec with the same authorized buffer
// until a newer frame supersedes it. Never retain a queue of screen images.
- (void)submitBuffer:(RTCCVPixelBuffer *)buffer ticket:(NSString *)ticket repeats:(NSUInteger)remaining {
    RTCVideoFrame *frame = [[PeerClass(RTCVideoFrame) alloc] initWithBuffer:buffer rotation:RTCVideoRotation_0
        timeStampNs:(int64_t)clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW)];
    [self.screen capturer:self.capturer didCaptureVideoFrame:frame];
    if (!remaining) return;
    __weak VoicePeer *weak = self;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 185 * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
        extern BOOL KlausVideoStillCurrent(NSString *ticket);
        VoicePeer *peer = weak;
        if (peer.screen && KlausVideoStillCurrent(ticket)) {
            [peer submitBuffer:buffer ticket:ticket repeats:remaining - 1];
        }
    });
}
#endif
- (void)handle:(NSDictionary *)message {
    NSString *command = message[@"action"];
    if ([command isEqual:@"prepare"]) [self prepare:[message[@"screen"] isEqual:@YES]];
#ifdef KLAUS_EMBEDDED_VOICE
    else if ([command isEqual:@"video"] && self.screen) {
        extern CVPixelBufferRef KlausTakeScreenVideo(NSString *ticket);
        CVPixelBufferRef pixels = KlausTakeScreenVideo(message[@"ticket"]);
        if (pixels) {
            RTCCVPixelBuffer *buffer = [[PeerClass(RTCCVPixelBuffer) alloc] initWithPixelBuffer:pixels];
            CVPixelBufferRelease(pixels);
            [self submitBuffer:buffer ticket:message[@"ticket"] repeats:6];
        }
        [self emit:@{@"type":@"frame", @"accepted":pixels ? @YES : @NO}];
    }
#endif
    else if ([command isEqual:@"microphone"] && self.screen) {
        BOOL enabled = [message[@"enabled"] isEqual:@YES];
        if (enabled && !self.track) {
            [self createMicrophoneTrack];
            if (!self.track) { [self fail:@"Microphone unavailable"]; return; }
        }
        [self.mixer setMuted:!enabled];
        [self.mixer silence:YES];
        if (enabled && !self.mixer.timer && ![self.mixer start:NO]) {
            [self fail:@"Microphone unavailable"];
            return;
        }
        self.track.isEnabled = enabled;
        self.audioSender.track = enabled ? self.track : nil;
        if (!enabled) {
            [self.mixer stop];
            self.track = nil;
        }
        [self emit:@{@"type":@"microphone", @"enabled":self.audioSender.track ? @YES : @NO}];
    }
    else if ([command isEqual:@"answer"]) {
        RTCSessionDescription *answer = [[PeerClass(RTCSessionDescription) alloc] initWithType:RTCSdpTypeAnswer sdp:message[@"sdp"]];
        __weak VoicePeer *weak = self;
        [self.peer setRemoteDescription:answer completionHandler:^(NSError *error) { if (error) [weak fail:@"Invalid audio answer"]; }];
    } else if ([command isEqual:@"activate"]) {
        BOOL socket = [message[@"socket"] boolValue];
        BOOL muted = [message[@"muted"] boolValue];
        [self.mixer setMuted:muted];
        [self.mixer silence:![message[@"speakerMuted"] isEqual:@NO]];
        if (![self.mixer start:socket]) { [self fail:@"Audio input or output is unavailable"]; return; }
        self.track.isEnabled = !muted;
        [self emit:@{@"type": @"active", @"voiceProcessing": (!socket && self.track != nil) ? @YES : @NO}];
    } else if ([command isEqual:@"mute"]) {
        BOOL muted = [message[@"muted"] boolValue];
        [self.mixer setMuted:muted];
        self.track.isEnabled = !muted;
    } else if ([command isEqual:@"statistics"]) {
        [self.mixer reportAudio];
        [self.peer statisticsWithCompletionHandler:^(RTCStatisticsReport *report) {
            uint64_t up = 0, down = 0, frames = 0, packets = 0;
            for (RTCStatistics *row in report.statistics.allValues) {
                if ([row.values[@"kind"] isEqual:@"audio"]) {
                    if ([row.type isEqual:@"outbound-rtp"]) up += [(NSNumber *)row.values[@"packetsSent"] unsignedLongLongValue];
                    if ([row.type isEqual:@"inbound-rtp"]) down += [(NSNumber *)row.values[@"packetsReceived"] unsignedLongLongValue];
                } else if ([row.type isEqual:@"outbound-rtp"] && [row.values[@"kind"] isEqual:@"video"]) {
                    frames += [(NSNumber *)row.values[@"framesSent"] unsignedLongLongValue];
                    packets += [(NSNumber *)row.values[@"packetsSent"] unsignedLongLongValue];
                }
            }
            [self emit:@{@"type":@"statistics", @"audioUp":@(up), @"audioDown":@(down),
                         @"microphoneTrack":self.track ? @YES : @NO, @"videoFrames":@(frames), @"videoPackets":@(packets)}];
        }];
    } else if ([command isEqual:@"send"]) {
        NSData *json = [NSJSONSerialization dataWithJSONObject:message[@"payload"] options:0 error:nil];
        if (![self.channel sendData:[[PeerClass(RTCDataBuffer) alloc] initWithData:json isBinary:NO]]) [self fail:@"Cannot send voice event"];
        else if (self.screen && [message[@"payload"][@"type"] isEqual:@"input.text.append"]) [self emit:@{@"type":@"submitted"}];
    } else if ([command isEqual:@"silence"]) [self.mixer silence:[message[@"value"] boolValue]];
    else if ([command isEqual:@"play"]) [self.mixer appendRemote:message[@"audio"]];
    else if ([command isEqual:@"injectInput"]) [self.mixer appendInjectedInput:message[@"audio"]];
}
- (void)peerConnection:(RTCPeerConnection *)peer didChangeIceGatheringState:(RTCIceGatheringState)state {
    if (state == RTCIceGatheringStateComplete) dispatch_async(dispatch_get_main_queue(), ^{ [self publishOffer]; });
}
- (void)peerConnection:(RTCPeerConnection *)peer didChangeIceConnectionState:(RTCIceConnectionState)state {
    if (state == RTCIceConnectionStateFailed) [self fail:@"Native audio connection failed"];
}
- (void)peerConnection:(RTCPeerConnection *)peer didChangeConnectionState:(RTCPeerConnectionState)state {
    if (state == RTCPeerConnectionStateFailed) [self fail:@"Native peer failed"];
    if (state == RTCPeerConnectionStateDisconnected) {
        __weak VoicePeer *weak = self;
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 5*NSEC_PER_SEC), dispatch_get_main_queue(), ^{
            if (weak.peer.connectionState == RTCPeerConnectionStateDisconnected) [weak fail:@"Native audio connection lost"];
        });
    }
}
- (void)peerConnection:(RTCPeerConnection *)peer didChangeSignalingState:(RTCSignalingState)state {}
- (void)peerConnection:(RTCPeerConnection *)peer didAddStream:(RTCMediaStream *)stream {}
- (void)peerConnection:(RTCPeerConnection *)peer didRemoveStream:(RTCMediaStream *)stream {}
- (void)peerConnectionShouldNegotiate:(RTCPeerConnection *)peer {}
- (void)peerConnection:(RTCPeerConnection *)peer didGenerateIceCandidate:(RTCIceCandidate *)candidate {}
- (void)peerConnection:(RTCPeerConnection *)peer didRemoveIceCandidates:(NSArray<RTCIceCandidate *> *)candidates {}
- (void)peerConnection:(RTCPeerConnection *)peer didOpenDataChannel:(RTCDataChannel *)channel {}
- (void)dataChannelDidChangeState:(RTCDataChannel *)channel {
    if (channel.readyState == RTCDataChannelStateOpen) [self emit:@{@"type": @"connected"}];
    if (channel.readyState == RTCDataChannelStateClosed) [self fail:@"Voice event channel closed"];
}
- (void)dataChannel:(RTCDataChannel *)channel didReceiveMessageWithBuffer:(RTCDataBuffer *)buffer {
    if (buffer.isBinary || buffer.data.length > 1024*1024) return;
    id event = [NSJSONSerialization JSONObjectWithData:buffer.data options:0 error:nil];
    if ([event isKindOfClass:NSDictionary.class]) [self emit:@{@"type": @"peer", @"payload": event}];
}
@end

static void EndVoice(VoicePeer *voice) {
    [voice.mixer stop];
    voice.channel.delegate = nil;
    voice.peer.delegate = nil;
    [voice.peer close];
    voice.channel = nil;
    voice.track = nil;
    voice.audioSender = nil;
    voice.capturer = nil;
    voice.screen = nil;
    voice.peer = nil;
    voice.factory = nil;
}

static BOOL InitializeVoice(void) {
    static dispatch_once_t once;
    static BOOL initialized;
    dispatch_once(&once, ^{
#ifdef KLAUS_EMBEDDED_VOICE
        void *library = dlopen("@executable_path/libKlausRTC.dylib", RTLD_LOCAL | RTLD_NOW | RTLD_FIRST);
        if (!library) return;
        __typeof__(&RTCInitializeSSL) initializeSSL = dlsym(library, "RTCInitializeSSL");
        void (*initTrials)(NSDictionary *) = dlsym(library, "RTCInitFieldTrialDictionary");
        NSString *const *enabled = (NSString *const *)dlsym(library, "kRTCFieldTrialEnabledValue");
        if (!initializeSSL || !initTrials || !enabled || !PeerClass(RTCPeerConnectionFactory)) return;
        initTrials(@{@"WebRTC-RtcEventLogKillSwitch": *enabled});
        initialized = initializeSSL();
#else
        // This process does not export RTC packet histories.
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
        RTCInitFieldTrialDictionary(@{@"WebRTC-RtcEventLogKillSwitch": kRTCFieldTrialEnabledValue});
#pragma clang diagnostic pop
        initialized = RTCInitializeSSL();
#endif
    });
    return initialized;
}

static void ListenForVoice(FILE *input, BOOL embedded) {
    __block VoicePeer *voice;
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        char *line = NULL;
        size_t capacity = 0;
        ssize_t length;
        while ((length = getline(&line, &capacity, input)) > 0 && length <= 1024*1024) {
            @autoreleasepool {
                NSData *data = [NSData dataWithBytes:line length:length];
                NSDictionary *row = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
                if (![row isKindOfClass:NSDictionary.class]) break;
                NSString *channel = embedded ? row[@"id"] : nil;
                NSDictionary *command = embedded ? row[@"command"] : row;
                if (embedded && (![channel isKindOfClass:NSString.class] || !channel.length)) break;
                if (![command isKindOfClass:NSDictionary.class]) break;
                dispatch_async(dispatch_get_main_queue(), ^{
                    if ([command[@"action"] isEqual:@"close"]) {
                        if ([voice.channelID isEqual:channel]) { EndVoice(voice); voice = nil; }
                        return;
                    }
                    if (!voice) {
                        voice = [VoicePeer new];
                        voice.channelID = channel;
                        voice.mixer = [VoiceAudioDevice new];
                        voice.mixer.channelID = channel;
                        if (!InitializeVoice()) { [voice fail:@"Audio initialization failed"]; voice = nil; return; }
                    }
                    if (!embedded || [voice.channelID isEqual:channel]) [voice handle:command];
                });
            }
        }
        free(line);
        dispatch_async(dispatch_get_main_queue(), ^{
            EndVoice(voice);
            voice = nil;
            if (!embedded) CFRunLoopStop(CFRunLoopGetMain());
        });
    });
}

#ifdef KLAUS_EMBEDDED_VOICE
// Dedicated pipes keep capture RPC backpressure off the microphone path.
void KlausStartVoiceChannel(void) {
    FILE *input = fdopen(3, "r");
    VoiceOutputStream = fdopen(4, "w");
    if (input && VoiceOutputStream) ListenForVoice(input, YES);
}
#else
int main(void) {
    @autoreleasepool {
        signal(SIGPIPE, SIG_IGN);
        VoiceOutputStream = stdout;
        ListenForVoice(stdin, NO);
        [[NSRunLoop currentRunLoop] addPort:[NSMachPort port] forMode:NSDefaultRunLoopMode];
        CFRunLoopRun();
        return 0;
    }
}
#endif
