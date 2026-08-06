"use client";

import Image from "next/image";

interface Props {
  videoRef: React.RefObject<HTMLVideoElement | null>;
  overlayCanvasRef: React.RefObject<HTMLCanvasElement | null>;
  guideSizePx?: number;
  showGuide?: boolean;
  cameraPermissionDenied?: boolean;
  locationPermissionDenied?: boolean;
  cameraResolutionTooLow?: boolean;
  deviceNotSupported?: boolean;
  /** Extra content rendered inside the camera box (e.g. processing/result overlays) */
  children?: React.ReactNode;
}

export default function CameraView({
  videoRef,
  overlayCanvasRef,
  guideSizePx = 200,
  showGuide = true,
  cameraPermissionDenied,
  locationPermissionDenied,
  cameraResolutionTooLow,
  deviceNotSupported,
  children,
}: Props) {
  return (
    <div className="relative w-fit mx-auto z-50 rounded-2xl overflow-hidden bg-[#f2f2f2] border border-[#b7b7b7] shadow-lg">
      <video
        ref={videoRef}
        className="w-96 h-96 object-cover"
        autoPlay
        muted
        playsInline
        disablePictureInPicture
      />
      <canvas
        ref={overlayCanvasRef}
        className="absolute top-0 left-0 w-full h-full pointer-events-none z-20"
      />

      {showGuide && (
        <div
          className="absolute top-1/2 left-1/2 pointer-events-none z-10"
          style={{
            width: `${guideSizePx}px`,
            height: `${guideSizePx}px`,
            transform: "translate(-50%, -50%)",
          }}
        >
          <Image
            src="/Green-Guide-Frame.png"
            alt="QR Scanning Guide"
            width={384}
            height={384}
            className="w-full h-full"
            style={{ opacity: 0.8 }}
            priority
          />
        </div>
      )}

      {/* Device not supported (camera focus distance > 0.25) */}
      {deviceNotSupported && (
        <div className="absolute inset-0 z-50 flex flex-col items-center justify-center gap-2 p-6 text-center">
          <p className="font-bold text-h2 text-black">Device not supported</p>
          <p className="text-body text-black">This device&apos;s camera is not compatible with scanning. Please try a different device.</p>
        </div>
      )}

      {/* Camera resolution too low */}
      {!deviceNotSupported && cameraResolutionTooLow && (
        <div className="absolute inset-0 z-50 flex flex-col items-center justify-center gap-2 p-6 text-center">
          <p className="font-bold text-h2 text-black">Camera resolution too low</p>
          <p className="text-body text-black">Please try a different device</p>
        </div>
      )}

      {/* Permission denied: camera and/or location */}
      {!deviceNotSupported && !cameraResolutionTooLow && (cameraPermissionDenied || locationPermissionDenied) && (
        <div className="absolute inset-0 z-50 flex flex-col items-center justify-center gap-6 px-5 py-6">
          {cameraPermissionDenied && (
            <div className="flex items-start gap-4">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src="/Camera_Black.png" alt="Camera" width={40} height={40} className="shrink-0 w-10 h-10 object-contain" />
              <p className="text-body text-black leading-snug">
                Camera access required. Please allow camera access in your browser or device settings, then tap &apos;Retry&apos;
              </p>
            </div>
          )}
          {locationPermissionDenied && (
            <div className="flex items-start gap-4">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src="/location.png" alt="Location" width={40} height={40} className="shrink-0 w-10 h-10 object-contain" />
              <p className="text-body text-black leading-snug">
                Location access required. Please allow location access in your browser or device settings, then tap &apos;Retry&apos;
              </p>
            </div>
          )}
        </div>
      )}

      {children}
    </div>
  );
}
