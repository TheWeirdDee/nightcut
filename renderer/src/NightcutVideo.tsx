import React from "react";
import { AbsoluteFill, Audio, Sequence, interpolate, useCurrentFrame } from "remotion";
import { NARRATION_ASSETS } from "./sampleProps";

export type SceneProp = {
  id: string;
  label: string;
  body: string;
  startFrame: number;
  endFrame: number;
  /** Approved asset ID. Resolved through the bundled registry, never a raw path. */
  narrationAssetId: string | null;
};

export type NightcutVideoProps = {
  title: string;
  scenes: SceneProp[];
};

const COLORS = {
  canvas: "#101116",
  panel: "#171922",
  border: "#242833",
  text: "#F1F3F7",
  secondary: "#A7ADBC",
  accent: "#B6A8FF",
  success: "#67D6A2",
};

const Scene: React.FC<{ scene: SceneProp; index: number }> = ({ scene, index }) => {
  const frame = useCurrentFrame();
  const duration = scene.endFrame - scene.startFrame;
  const narrationUrl = scene.narrationAssetId ? NARRATION_ASSETS[scene.narrationAssetId] ?? null : null;

  // The adapter checked the take against the manifest; this is the build-time
  // half of the same guarantee. A silent empty <Audio> would ship a video whose
  // narration is missing, so a registry miss stops the render instead.
  if (scene.narrationAssetId !== null && narrationUrl === null) {
    throw new Error(
      `Narration asset "${scene.narrationAssetId}" is not built into this renderer (scene "${scene.id}").`,
    );
  }
  const enter = interpolate(frame, [0, 18], [0, 1], { extrapolateRight: "clamp" });
  const lift = interpolate(frame, [0, 18], [18, 0], { extrapolateRight: "clamp" });
  const drift = interpolate(frame, [0, duration], [0, -10], { extrapolateRight: "clamp" });

  return (
    <AbsoluteFill
      style={{
        backgroundColor: COLORS.canvas,
        padding: 72,
        justifyContent: "center",
        fontFamily: "Inter, 'Helvetica Neue', Arial, sans-serif",
      }}
    >
      <div
        style={{
          position: "absolute",
          inset: 40,
          border: `1px solid ${COLORS.border}`,
          borderRadius: 10,
          backgroundColor: COLORS.panel,
        }}
      />
      <div
        style={{
          position: "relative",
          opacity: enter,
          transform: `translateY(${lift + drift}px)`,
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 12,
            marginBottom: 28,
            fontSize: 13,
            letterSpacing: 2,
            textTransform: "uppercase",
            color: COLORS.accent,
          }}
        >
          <span>Scene {String(index + 1).padStart(2, "0")}</span>
          <span style={{ color: COLORS.border }}>|</span>
          <span style={{ color: COLORS.secondary }}>{scene.label}</span>
        </div>
        <h1
          style={{
            margin: 0,
            fontSize: 58,
            lineHeight: 1.1,
            letterSpacing: -1,
            color: COLORS.text,
            maxWidth: 900,
          }}
        >
          {scene.body}
        </h1>
        <div
          style={{
            marginTop: 36,
            height: 3,
            width: 160,
            backgroundColor: COLORS.success,
            opacity: enter,
          }}
        />
      </div>
      {narrationUrl ? <Audio src={narrationUrl} /> : null}
    </AbsoluteFill>
  );
};

export const NightcutVideo: React.FC<NightcutVideoProps> = ({ title, scenes }) => {
  return (
    <AbsoluteFill style={{ backgroundColor: COLORS.canvas }}>
      <div
        style={{
          position: "absolute",
          top: 36,
          left: 72,
          fontSize: 15,
          letterSpacing: 1,
          color: COLORS.secondary,
          fontFamily: "Inter, 'Helvetica Neue', Arial, sans-serif",
        }}
      >
        {title}
      </div>
      {scenes.map((scene, index) => (
        <Sequence
          key={scene.id}
          from={scene.startFrame}
          durationInFrames={scene.endFrame - scene.startFrame}
          name={`${scene.label} (${scene.id})`}
        >
          <Scene scene={scene} index={index} />
        </Sequence>
      ))}
    </AbsoluteFill>
  );
};

export { NARRATION_ASSETS };
