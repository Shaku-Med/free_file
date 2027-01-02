import { useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";

/** Each step doubles the last; growing it gradually is what makes the result soft. */
const STEPS = [
  [8, 5],
  [16, 10],
  [32, 20],
  [64, 40],
  [128, 80],
] as const;

/** Shrinks the cover to a few pixels and grows it back. Painted once, so unlike a CSS blur it costs nothing while the video plays. */
function paintGlow(canvas: HTMLCanvasElement, image: HTMLImageElement) {
  let from: CanvasImageSource = image;
  STEPS.forEach(([width, height], i) => {
    const target = i === STEPS.length - 1 ? canvas : document.createElement("canvas");
    target.width = width;
    target.height = height;
    const ctx = target.getContext("2d");
    if (!ctx) return;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(from, 0, 0, width, height);
    from = target;
  });
}

function Glow({ cover }: { cover: string }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [painted, setPainted] = useState(false);

  useEffect(() => {
    const image = new Image();
    image.onload = () => {
      if (!canvasRef.current) return;
      paintGlow(canvasRef.current, image);
      setPainted(true);
    };
    image.src = cover;
    return () => {
      image.onload = null;
    };
  }, [cover]);

  return (
    <motion.canvas
      ref={canvasRef}
      className="absolute inset-0 h-full w-full"
      initial={{ opacity: 0 }}
      animate={{ opacity: painted ? 1 : 0 }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.6 }}
    />
  );
}

/** The playing reel's cover, stretched and softened over the whole page. */
export function ReelGlow({ cover }: { cover: string | null }) {
  return <AnimatePresence>{cover ? <Glow key={cover} cover={cover} /> : null}</AnimatePresence>;
}
