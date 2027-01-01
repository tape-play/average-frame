
import * as MP4Box from './mp4box.all.js';

// --------------------------------------------------
// WORKER STATE
// --------------------------------------------------

let decoder = null;

let sourceDurationUs = 0;

let WIDTH = 0;
let HEIGHT = 0;
let FPS = 0;

let totalFramesToDecode = 0;
let framesDecodedCounter = 0;
let extractedSamplesCounter = 0;

let isAbortRequested = false;
let isFinalizing = false;

let pendingSourceFrame = null;
let selectedFrameChain = Promise.resolve();

// --------------------------------------------------
// IMAGE DATA
// --------------------------------------------------

let sourceCanvas = null;
let sourceCtx = null;

// Global accumulated image.
let averageImageData = null;


// --------------------------------------------------
// WORKER MESSAGES
// --------------------------------------------------

self.onmessage = async (e) => {

    const {
        type,
        fileBuffer,
        fileType
    } = e.data;

    if (type === 'STOP_RENDER') {

        isAbortRequested = true;

        if (decoder && decoder.state === 'configured') {
            await decoder.flush();
        }

        if (pendingSourceFrame) {
            pendingSourceFrame.close();
            pendingSourceFrame = null;
        }

        await selectedFrameChain;

        if (!isFinalizing) {
            isFinalizing = true;
            await finalizeVideo();
        }

        return;
    }

    if (type === 'START_RENDER') {

        if (/image/i.test(fileType)) {
            processImage(fileBuffer);
            return;
        }

        isAbortRequested = false;
        isFinalizing = false;

        framesDecodedCounter = 0;
        extractedSamplesCounter = 0;

        if (pendingSourceFrame) {
            pendingSourceFrame.close();
            pendingSourceFrame = null;
        }

        selectedFrameChain = Promise.resolve();

        await startVideoProcessing(fileBuffer);

    }

};


// --------------------------------------------------
// START VIDEO PROCESSING
// --------------------------------------------------

async function startVideoProcessing(fileBuffer) {

    const mp4boxfile = MP4Box.default
        ? MP4Box.default.createFile()
        : MP4Box.createFile();

    mp4boxfile.onError = (err) => {
        console.error('MP4Box error:', err);
    };


    mp4boxfile.onReady = (info) => {

        const videoTrack = info.videoTracks[0];

        if (!videoTrack) {
            console.error('Video track missing.');
            return;
        }

        // Use native source dimensions.

        WIDTH = videoTrack.video.width;
        HEIGHT = videoTrack.video.height;

        // Determine source frame rate.

        FPS = videoTrack.nb_samples /
            (videoTrack.duration / videoTrack.timescale);

        if (!Number.isFinite(FPS) || FPS <= 0) {
            FPS = videoTrack.video.frame_rate || 25;
        }

        sourceDurationUs = Math.round(
            videoTrack.duration /
            videoTrack.timescale *
            1_000_000
        );

        totalFramesToDecode =
            videoTrack.nb_samples;

        console.log('Source video:', {
            width: WIDTH,
            height: HEIGHT,
            fps: FPS,
            frames: totalFramesToDecode
        });

        // Initialize source canvas.

        sourceCanvas = new OffscreenCanvas(WIDTH, HEIGHT);

        sourceCtx = sourceCanvas.getContext('2d', {
            willReadFrequently: true
        });

        // Initialize global average image.

        averageImageData = {width:WIDTH,height:HEIGHT,data:new Array(WIDTH*HEIGHT*4).fill(0)};

        // Decoder.

        decoder = new VideoDecoder({

            output: (videoFrame) => {

                if (isAbortRequested) {
                    videoFrame.close();
                    return;
                }

                selectSourceFrame(videoFrame);

            },

            error: (err) => {
                console.error('VideoDecoder error:', err);
            }

        });


        // Configure decoder.

        const descriptionConfig =
            extractCodecDescription(mp4boxfile, videoTrack);

        const decoderConfig = {

            codec: videoTrack.codec,

            codedWidth: WIDTH,

            codedHeight: HEIGHT

        };

        if (descriptionConfig) {
            decoderConfig.description = descriptionConfig;
        }

        decoder.configure(decoderConfig);


        // Extract video samples.

        mp4boxfile.setExtractionOptions(
            videoTrack.id,
            null,
            {
                nbSamples: videoTrack.nb_samples
            }
        );

        mp4boxfile.start();


        // Sample extraction callback.

        mp4boxfile.onSamples = async (
            track_id,
            ref,
            samples
        ) => {

            if (isAbortRequested) return;

            extractedSamplesCounter += samples.length;

            for (const sample of samples) {

                const chunk = new EncodedVideoChunk({

                    type: sample.is_sync
                        ? 'key'
                        : 'delta',

                    timestamp:
                        sample.cts /
                        sample.timescale *
                        1_000_000,

                    duration:
                        sample.duration /
                        sample.timescale *
                        1_000_000,

                    data: sample.data

                });

                decoder.decode(chunk);

            }

            if (
                extractedSamplesCounter >= totalFramesToDecode &&
                !isAbortRequested &&
                !isFinalizing
            ) {

                isFinalizing = true;

                await decoder.flush();

                flushPendingSourceFrame();

                await selectedFrameChain;

                await finalizeVideo();

            }

        };

    };


    fileBuffer.fileStart = 0;

    mp4boxfile.appendBuffer(fileBuffer);

    mp4boxfile.flush();

}


// --------------------------------------------------
// SOURCE FRAME SELECTION
// --------------------------------------------------

function selectSourceFrame(videoFrame) {

    if (!pendingSourceFrame) {

        pendingSourceFrame = videoFrame;

        return;

    }

    const previousFrame = pendingSourceFrame;

    pendingSourceFrame = videoFrame;

    const boundary = (
        previousFrame.timestamp +
        videoFrame.timestamp
    ) / 2;

    enqueueSelectedFrame(previousFrame, boundary);

}


function flushPendingSourceFrame() {

    if (!pendingSourceFrame) return;

    const frame = pendingSourceFrame;

    pendingSourceFrame = null;

    enqueueSelectedFrame(frame, sourceDurationUs);

}


// --------------------------------------------------
// FRAME QUEUE
// --------------------------------------------------

function enqueueSelectedFrame(videoFrame, boundary) {

    selectedFrameChain = selectedFrameChain
        .then(async () => {

            if (isAbortRequested) {
                videoFrame.close();
                return;
            }

            await processSelectedFrame(
                videoFrame,
                boundary
            );

        })
        .catch(err => {

            console.error('Frame processing error:', err);

            videoFrame.close();

        });

    return selectedFrameChain;

}


// --------------------------------------------------
// FRAME PROCESSING
// --------------------------------------------------

async function processSelectedFrame(videoFrame, boundary) {

    if (isAbortRequested) {
        videoFrame.close();
        return;
    }

    try {

        // Draw decoded frame to source canvas.

        sourceCtx.drawImage(
            videoFrame,
            0,
            0,
            WIDTH,
            HEIGHT
        );

        // Extract ImageData.

        const imageData = sourceCtx.getImageData(
            0,
            0,
            WIDTH,
            HEIGHT
        );

        // Your processing function.

        renderFrame(imageData);

        // Accumulate RGB values.

        accumulateFrame(imageData);

        framesDecodedCounter++;

        self.postMessage({

            type: 'PROGRESS',

            current: framesDecodedCounter,

            total: totalFramesToDecode

        });

    } finally {

        videoFrame.close();

    }

}


// --------------------------------------------------
// RENDER FUNCTION
// --------------------------------------------------

function renderFrame(imageData) {

    // Empty rendering function.
    //
    // imageData.data contains RGBA pixel values.
    //
    // Add your image processing here.

}


// --------------------------------------------------
// IMAGE AVERAGING
// --------------------------------------------------

function accumulateFrame(imageData) {
    console.log(imageData.data[0]);
    for (let i = 0; i < imageData.data.length; i += 4) {
        averageImageData.data[i]     += imageData.data[i];
        averageImageData.data[i + 1] += imageData.data[i + 1];
        averageImageData.data[i + 2] += imageData.data[i + 2];

    }

}


// --------------------------------------------------
// FINALIZE AVERAGE IMAGE
// --------------------------------------------------

function calculateAverageImage() {

    if (!averageImageData || framesDecodedCounter === 0) {
        return null;
    }

    const divisor = framesDecodedCounter;

    for (let i = 0; i < averageImageData.data.length; i += 4) {

        averageImageData.data[i] = Math.round(averageImageData.data[i] / divisor);

        averageImageData.data[i + 1] = Math.round(averageImageData.data[i + 1] / divisor);

        averageImageData.data[i + 2] = Math.round(averageImageData.data[i + 2] / divisor);

        averageImageData.data[i + 3] = 255;

    }

    return averageImageData;

}


// --------------------------------------------------
// IMAGE PROCESSING
// --------------------------------------------------

function processImage(image) {

    // To be implemented separately.

}


// --------------------------------------------------
// FINALIZATION
// --------------------------------------------------

async function finalizeVideo() {

    console.log('Calculating average image...');
    const result = calculateAverageImage();

    if (result) {

        // Transfer the pixel buffer back to main thread.

        self.postMessage({

            type: 'COMPLETE',

            imageData: new ImageData(new Uint8ClampedArray(averageImageData.data), WIDTH, HEIGHT)

        }, result);

    }

    // Cleanup.

    if (decoder && decoder.state !== 'closed') {
        decoder.close();
    }

    decoder = null;

    pendingSourceFrame = null;

    averageImageData = null;

    sourceCanvas = null;
    sourceCtx = null;

    selectedFrameChain = Promise.resolve();

    framesDecodedCounter = 0;
    extractedSamplesCounter = 0;

    sourceDurationUs = 0;

    isFinalizing = false;

}


// --------------------------------------------------
// AVC CODEC DESCRIPTION EXTRACTION
// --------------------------------------------------

function extractCodecDescription(mp4file, track) {

    try {

        const fileInstance = mp4file.default || mp4file;

        if (!fileInstance.moov || !fileInstance.moov.traks) {
            return null;
        }

        const trak = fileInstance.moov.traks.find(
            t => t.tkhd &&
            t.tkhd.track_id === track.id
        );

        if (
            !trak ||
            !trak.mdia ||
            !trak.mdia.minf ||
            !trak.mdia.minf.stbl ||
            !trak.mdia.minf.stbl.stsd
        ) {
            return null;
        }

        const entries = trak.mdia.minf.stbl.stsd.entries;

        if (!entries || entries.length === 0) {
            return null;
        }

        for (const entry of entries) {

            const box = entry.avcC;

            if (box && box.SPS && box.PPS) {

                const sps = box.SPS[0]
                    ? (
                        box.SPS[0].nxt ||
                        box.SPS[0].data ||
                        box.SPS[0]
                    )
                    : null;

                const pps = box.PPS[0]
                    ? (
                        box.PPS[0].nxt ||
                        box.PPS[0].data ||
                        box.PPS[0]
                    )
                    : null;

                if (sps && pps) {

                    const spsArr = new Uint8Array(sps);
                    const ppsArr = new Uint8Array(pps);

                    const avcC = new Uint8Array(
                        11 +
                        spsArr.byteLength +
                        ppsArr.byteLength
                    );

                    avcC[0] = 1;
                    avcC[1] = box.AVCProfileIndication || spsArr[1];
                    avcC[2] = box.profile_compatibility || spsArr[2];
                    avcC[3] = box.AVCLevelIndication || spsArr[3];

                    avcC[4] = 0xFF;
                    avcC[5] = 0xE1;

                    avcC[6] = (spsArr.byteLength >> 8) & 0xFF;
                    avcC[7] = spsArr.byteLength & 0xFF;

                    avcC.set(spsArr, 8);

                    const ppsOffset = 8 + spsArr.byteLength;

                    avcC[ppsOffset] = 1;

                    avcC[ppsOffset + 1] =
                        (ppsArr.byteLength >> 8) & 0xFF;

                    avcC[ppsOffset + 2] =
                        ppsArr.byteLength & 0xFF;

                    avcC.set(ppsArr, ppsOffset + 3);

                    return avcC;

                }

            }

        }

    } catch (err) {

        console.error('Codec extraction error:', err);

    }

    return null;

}
