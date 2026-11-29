import React from "react";
import { Composition } from "remotion";
import { NightcutVideo, type NightcutVideoProps } from "./NightcutVideo";
import { SAMPLE_BASE_PROPS, SAMPLE_SCENES } from "./sampleProps";

const FPS = 30;
const WIDTH = 1280;
const HEIGHT = 720;

const defaultProps: NightcutVideoProps = {
  title: SAMPLE_BASE_PROPS.title,
  scenes: SAMPLE_SCENES,
};

export const RemotionRoot: React.FC = () => {
  const durationFrames = SAMPLE_SCENES.reduce(
    (max, scene) => Math.max(max, scene.endFrame),
    0,
  );

  return (
    <Composition
      id="Nightcut"
      component={NightcutVideo}
      durationInFrames={durationFrames}
      fps={FPS}
      width={WIDTH}
      height={HEIGHT}
      defaultProps={defaultProps}
    />
  );
};
