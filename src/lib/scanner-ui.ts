// Shared canvas overlay helper used by both QR and CM scanner flows.
// Draws a pill-shaped guide message near the bottom of the video overlay,
// optionally with a progress bar.

export const drawGuideMessage = (
  ctx: CanvasRenderingContext2D,
  message: string,
  width: number,
  height: number,
  bg: string,
  progress?: number,
) => {
  const REFERENCE_RESOLUTION = 1600;
  const scaleFactor = Math.min(width, height) / REFERENCE_RESOLUTION;

  const fontSize = 60 * scaleFactor;
  const padding = 80 * scaleFactor;
  const minButtonWidth = 200 * scaleFactor;
  const marginFromEdge = 40 * scaleFactor;
  const baseButtonHeight = 100 * scaleFactor;
  const extendedButtonHeight = 160 * scaleFactor;
  const bottomMargin = 80 * scaleFactor;
  const cornerRadius = 999; // fully rounded pill

  ctx.font = `bold ${fontSize}px Arial, sans-serif`;
  const textWidth = ctx.measureText(message).width;

  const buttonWidth = progress !== undefined
    ? width * 0.75
    : Math.min(Math.max(textWidth + padding, minButtonWidth), width - marginFromEdge);

  const buttonHeight =
    progress !== undefined ? extendedButtonHeight : baseButtonHeight;

  const buttonX = (width - buttonWidth) / 2;
  const buttonY = height - buttonHeight - bottomMargin;

  ctx.save();

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";

  ctx.shadowColor = "rgba(0, 0, 0, 0.15)";
  ctx.shadowBlur = 10 * scaleFactor;
  ctx.shadowOffsetY = 3 * scaleFactor;

  const radius = progress !== undefined ? 16 * scaleFactor : cornerRadius;

  ctx.fillStyle = bg;
  ctx.beginPath();
  ctx.roundRect(buttonX, buttonY, buttonWidth, buttonHeight, radius);
  ctx.fill();

  ctx.shadowColor = "transparent";

  ctx.fillStyle = "#ffffff";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";

  const textY =
    progress !== undefined
      ? buttonY + buttonHeight * 0.33
      : buttonY + buttonHeight / 2;
  ctx.fillText(message, buttonX + buttonWidth / 2, textY);

  if (progress !== undefined) {
    const barSidePad = 24 * scaleFactor;
    const progressBarWidth = buttonWidth - barSidePad * 2;
    const progressBarHeight = 14 * scaleFactor;
    const progressBarX = buttonX + barSidePad;
    const progressBarY = buttonY + buttonHeight * 0.65;
    const progressBarRadius = progressBarHeight / 2;

    // Track
    ctx.fillStyle = "rgba(255, 255, 255, 0.35)";
    ctx.beginPath();
    ctx.roundRect(
      progressBarX,
      progressBarY,
      progressBarWidth,
      progressBarHeight,
      progressBarRadius,
    );
    ctx.fill();

    // Fill
    const progressWidth = Math.max((progressBarWidth * progress) / 100, progressBarHeight);
    ctx.fillStyle = "#ffffff";
    ctx.beginPath();
    ctx.roundRect(
      progressBarX,
      progressBarY,
      progressWidth,
      progressBarHeight,
      progressBarRadius,
    );
    ctx.fill();
  }

  ctx.restore();
};
