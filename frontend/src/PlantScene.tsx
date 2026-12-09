import lightScene from "./assets/ascii-plant-light.png";
import darkScene from "./assets/ascii-plant-dark.png";
import lightThumbnail from "./assets/ascii-plant-light-thumbnail.png";
import darkThumbnail from "./assets/ascii-plant-dark-thumbnail.png";
import "./plant-scene.css";

const sizes = "(max-width: 720px) 242px, 440px";

export default function PlantScene() {
  return <>
    <img className="cdx-plant-scene cdx-plant-light" src={lightScene} srcSet={`${lightThumbnail} 242w, ${lightScene} 1760w`}
      sizes={sizes} alt="" width={1760} height={1920} decoding="async" draggable={false} />
    <img className="cdx-plant-scene cdx-plant-dark" src={darkScene} srcSet={`${darkThumbnail} 242w, ${darkScene} 1760w`}
      sizes={sizes} alt="" width={1760} height={1920} decoding="async" draggable={false} />
  </>;
}
