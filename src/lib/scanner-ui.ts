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
  const extendedButtonHeight = 140 * scaleFactor;
  const bottomMargin = 100 * scaleFactor;
  const cornerRadius = 30 * scaleFactor;

  ctx.font = `bold ${fontSize}px Arial, sans-serif`;

  const textWidth = ctx.measureText(message).width;

  const buttonWidth = Math.min(
    Math.max(textWidth + padding, minButtonWidth),
    width - marginFromEdge,
  );
  const buttonHeight =
    progress !== undefined ? extendedButtonHeight : baseButtonHeight;
  const buttonX = (width - buttonWidth) / 2;
  const buttonY = height - buttonHeight - bottomMargin;

  ctx.save();

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";

  ctx.shadowColor = "rgba(0, 0, 0, 0.2)";
  ctx.shadowBlur = 8 * scaleFactor;
  ctx.shadowOffsetY = 2 * scaleFactor;

  ctx.fillStyle = bg;
  ctx.beginPath();
  ctx.roundRect(buttonX, buttonY, buttonWidth, buttonHeight, cornerRadius);
  ctx.fill();

  ctx.shadowColor = "transparent";

  ctx.fillStyle = "#000000";
  ctx.font = `bold ${fontSize}px Arial, sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";

  const textY =
    progress !== undefined
      ? buttonY + 40 * scaleFactor
      : buttonY + buttonHeight / 2;
  ctx.fillText(message, buttonX + buttonWidth / 2, textY);

  if (progress !== undefined) {
    const progressBarPadding = 20 * scaleFactor;
    const progressBarWidth = buttonWidth - 40 * scaleFactor;
    const progressBarHeight = 20 * scaleFactor;
    const progressBarX = buttonX + progressBarPadding;
    const progressBarY = buttonY + buttonHeight - 50 * scaleFactor;
    const progressBarRadius = 10 * scaleFactor;

    ctx.fillStyle = "rgba(0, 0, 0, 0.2)";
    ctx.beginPath();
    ctx.roundRect(
      progressBarX,
      progressBarY,
      progressBarWidth,
      progressBarHeight,
      progressBarRadius,
    );
    ctx.fill();

    const progressWidth = (progressBarWidth * progress) / 100;
    ctx.fillStyle = "#000000";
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
