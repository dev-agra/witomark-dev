// Optimized Enhanced Blur Detection System with performance improvements
export interface BlurMetrics {
  laplacianVariance: number;
  brennerGradient: number;
  sobelVariance: number;
  tenengradVariance: number;
  fftEnergy: number; // New: FFT-based frequency domain analysis
  combinedScore: number;
  confidence: number; // New: confidence level of the measurement
}

export interface BlurDetectionConfig {
  historySize: number;
  minThreshold: number;
  adaptiveWeight: number;
  roiEnabled: boolean; // Region of Interest processing
  downsampleFactor: number; // Performance optimization
}

export class OptimizedBlurDetector {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private blurHistory: BlurMetrics[] = [];
  private readonly config: BlurDetectionConfig;
  private adaptiveThreshold: number;
  private performanceMetrics = {
    avgProcessingTime: 0,
    frameCount: 0,
    lastFrameTime: 0
  };

  // Pre-allocated arrays for better performance
  private grayBuffer?: Float32Array;
  private gradientBuffer?: Float32Array;

  constructor(config: Partial<BlurDetectionConfig> = {}) {
    this.config = {
      historySize: 8,
      minThreshold: 12,
      adaptiveWeight: 0.8,
      roiEnabled: true,
      downsampleFactor: 2,
      ...config
    };
    
    this.adaptiveThreshold = this.config.minThreshold;
    this.canvas = document.createElement('canvas');
    const context = this.canvas.getContext('2d');
    if (!context) {
      throw new Error('Failed to get canvas context');
    }
    this.ctx = context;
  }

  // Optimized grayscale conversion with ROI support
  private convertToGrayscale(imageData: ImageData, roi?: {x: number, y: number, width: number, height: number}): {gray: Float32Array, width: number, height: number} {
    const { data, width, height } = imageData;
    
    // Use ROI if specified and enabled
    const processWidth = roi && this.config.roiEnabled ? roi.width : width;
    const processHeight = roi && this.config.roiEnabled ? roi.height : height;
    const startX = roi && this.config.roiEnabled ? roi.x : 0;
    const startY = roi && this.config.roiEnabled ? roi.y : 0;
    
    // Downsample for performance
    const downWidth = Math.floor(processWidth / this.config.downsampleFactor);
    const downHeight = Math.floor(processHeight / this.config.downsampleFactor);
    
    // Reuse buffer if possible
    const bufferSize = downWidth * downHeight;
    if (!this.grayBuffer || this.grayBuffer.length !== bufferSize) {
      this.grayBuffer = new Float32Array(bufferSize);
    }
    
    const gray = this.grayBuffer;
    const factor = this.config.downsampleFactor;
    
    for (let y = 0; y < downHeight; y++) {
      for (let x = 0; x < downWidth; x++) {
        const srcX = startX + x * factor;
        const srcY = startY + y * factor;
        const srcIdx = (srcY * width + srcX) * 4;
        
        // Optimized grayscale conversion
        gray[y * downWidth + x] = 
          0.299 * data[srcIdx] + 
          0.587 * data[srcIdx + 1] + 
          0.114 * data[srcIdx + 2];
      }
    }
    
    return { gray, width: downWidth, height: downHeight };
  }

  // Enhanced Laplacian with edge handling
  private calculateLaplacianVariance(gray: Float32Array, width: number, height: number): number {
    const kernel = [0, -1, 0, -1, 4, -1, 0, -1, 0];
    let sum = 0;
    let sumSquared = 0;
    let count = 0;

    // Skip border pixels for cleaner calculation
    for (let y = 1; y < height - 1; y++) {
      for (let x = 1; x < width - 1; x++) {
        let convolution = 0;
        
        // Unrolled convolution for performance
        const center = y * width + x;
        convolution += gray[center - width - 1] * kernel[0]; // top-left
        convolution += gray[center - width] * kernel[1];     // top
        convolution += gray[center - width + 1] * kernel[2]; // top-right
        convolution += gray[center - 1] * kernel[3];         // left
        convolution += gray[center] * kernel[4];             // center
        convolution += gray[center + 1] * kernel[5];         // right
        convolution += gray[center + width - 1] * kernel[6]; // bottom-left
        convolution += gray[center + width] * kernel[7];     // bottom
        convolution += gray[center + width + 1] * kernel[8]; // bottom-right
        
        sum += convolution;
        sumSquared += convolution * convolution;
        count++;
      }
    }

    if (count === 0) return 0;
    const mean = sum / count;
    const variance = (sumSquared / count) - (mean * mean);
    return Math.max(0, variance);
  }

  // Optimized Brenner gradient
  private calculateBrennerGradient(gray: Float32Array, width: number, height: number): number {
    let sum = 0;
    const totalPixels = width * height;
    
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width - 2; x++) {
        const idx = y * width + x;
        const diff = gray[idx + 2] - gray[idx];
        sum += diff * diff;
      }
    }
    
    return sum / totalPixels;
  }

  // Enhanced Sobel with optimized kernel operations
  private calculateSobelVariance(gray: Float32Array, width: number, height: number): number {
    let sum = 0;
    let sumSquared = 0;
    let count = 0;

    for (let y = 1; y < height - 1; y++) {
      for (let x = 1; x < width - 1; x++) {
        const center = y * width + x;
        
        // Optimized Sobel calculation
        const gx = 
          -gray[center - width - 1] + gray[center - width + 1] +
          -2 * gray[center - 1] + 2 * gray[center + 1] +
          -gray[center + width - 1] + gray[center + width + 1];
          
        const gy = 
          -gray[center - width - 1] - 2 * gray[center - width] - gray[center - width + 1] +
          gray[center + width - 1] + 2 * gray[center + width] + gray[center + width + 1];
        
        const magnitude = Math.sqrt(gx * gx + gy * gy);
        sum += magnitude;
        sumSquared += magnitude * magnitude;
        count++;
      }
    }

    if (count === 0) return 0;
    const mean = sum / count;
    const variance = (sumSquared / count) - (mean * mean);
    return Math.max(0, variance);
  }

  // Optimized Tenengrad
  private calculateTenengradVariance(gray: Float32Array, width: number, height: number): number {
    let sum = 0;
    let count = 0;
    
    for (let y = 1; y < height - 1; y++) {
      for (let x = 1; x < width - 1; x++) {
        const center = y * width + x;
        const gx = gray[center + 1] - gray[center - 1];
        const gy = gray[center + width] - gray[center - width];
        const magnitude = gx * gx + gy * gy; // Skip sqrt for performance
        sum += magnitude;
        count++;
      }
    }
    
    return count > 0 ? sum / count : 0;
  }

  // New: FFT-based frequency domain analysis for blur detection
  private calculateFFTEnergy(gray: Float32Array, width: number, height: number): number {
    // Simple frequency domain analysis using gradient energy
    // This is a simplified version - full FFT would require additional library
    let highFreqEnergy = 0;
    let totalEnergy = 0;
    
    for (let y = 1; y < height - 1; y++) {
      for (let x = 1; x < width - 1; x++) {
        const center = y * width + x;
        
        // Calculate local gradient energy
        const dx = gray[center + 1] - gray[center - 1];
        const dy = gray[center + width] - gray[center - width];
        const energy = dx * dx + dy * dy;
        
        totalEnergy += energy;
        
        // High frequency component (simplified)
        if (energy > totalEnergy / ((y + 1) * width + x + 1)) {
          highFreqEnergy += energy;
        }
      }
    }
    
    return totalEnergy > 0 ? (highFreqEnergy / totalEnergy) * 100 : 0;
  }

  // Calculate confidence based on measurement consistency
  private calculateConfidence(metrics: Omit<BlurMetrics, 'combinedScore' | 'confidence'>): number {
    const scores = [
      Math.min(metrics.laplacianVariance / 50, 1),
      Math.min(metrics.brennerGradient / 500, 1),
      Math.min(metrics.sobelVariance / 50, 1),
      Math.min(metrics.tenengradVariance / 5000, 1),
      Math.min(metrics.fftEnergy / 50, 1)
    ];
    
    const mean = scores.reduce((a, b) => a + b) / scores.length;
    const variance = scores.reduce((acc, score) => acc + Math.pow(score - mean, 2), 0) / scores.length;
    
    // Higher confidence when measurements agree (low variance)
    return Math.max(0, Math.min(1, 1 - Math.sqrt(variance))) * 100;
  }

  // Enhanced blur analysis with performance tracking
  analyzeBlur(video: HTMLVideoElement, roi?: {x: number, y: number, width: number, height: number}): BlurMetrics {
    const startTime = performance.now();
    
    // Update canvas size only if needed
    if (this.canvas.width !== video.videoWidth || this.canvas.height !== video.videoHeight) {
      this.canvas.width = video.videoWidth;
      this.canvas.height = video.videoHeight;
    }
    
    this.ctx.drawImage(video, 0, 0);
    const imageData = this.ctx.getImageData(0, 0, this.canvas.width, this.canvas.height);
    
    // Convert to grayscale with ROI support
    const { gray, width, height } = this.convertToGrayscale(imageData, roi);
    
    // Calculate all metrics
    const baseMetrics = {
      laplacianVariance: this.calculateLaplacianVariance(gray, width, height),
      brennerGradient: this.calculateBrennerGradient(gray, width, height),
      sobelVariance: this.calculateSobelVariance(gray, width, height),
      tenengradVariance: this.calculateTenengradVariance(gray, width, height),
      fftEnergy: this.calculateFFTEnergy(gray, width, height)
    };
    
    const confidence = this.calculateConfidence(baseMetrics);
    
    // Enhanced scoring with confidence weighting
    const normalizedScores = {
      laplacian: Math.min(baseMetrics.laplacianVariance / 100, 1),
      brenner: Math.min(baseMetrics.brennerGradient / 1000, 1),
      sobel: Math.min(baseMetrics.sobelVariance / 100, 1),
      tenengrad: Math.min(baseMetrics.tenengradVariance / 10000, 1),
      fft: Math.min(baseMetrics.fftEnergy / 50, 1)
    };
    
    // Adaptive weights based on confidence
    const confidenceWeight = confidence / 100;
    const baseWeight = (1 - confidenceWeight) * 0.2;
    
    const combinedScore = (
      normalizedScores.laplacian * (0.25 + baseWeight) +
      normalizedScores.brenner * (0.2 + baseWeight) +
      normalizedScores.sobel * (0.2 + baseWeight) +
      normalizedScores.tenengrad * (0.15 + baseWeight) +
      normalizedScores.fft * (0.2 + baseWeight)
    ) * 100;
    
    const metrics: BlurMetrics = {
      ...baseMetrics,
      combinedScore,
      confidence
    };
    
    // Update history and adaptive threshold
    this.blurHistory.push(metrics);
    if (this.blurHistory.length > this.config.historySize) {
      this.blurHistory.shift();
    }
    
    // Update performance metrics
    const processingTime = performance.now() - startTime;
    this.performanceMetrics.frameCount++;
    this.performanceMetrics.avgProcessingTime = 
      (this.performanceMetrics.avgProcessingTime * (this.performanceMetrics.frameCount - 1) + processingTime) / 
      this.performanceMetrics.frameCount;
    this.performanceMetrics.lastFrameTime = processingTime;
    
    return metrics;
  }

  // Enhanced stability check with confidence consideration
  private areMetricsStable(): boolean {
    if (this.blurHistory.length < this.config.historySize) return false;
    
    const recentMetrics = this.blurHistory.slice(-this.config.historySize);
    const scores = recentMetrics.map(m => m.combinedScore);
    const confidences = recentMetrics.map(m => m.confidence);
    
    const avgConfidence = confidences.reduce((a, b) => a + b) / confidences.length;
    const mean = scores.reduce((a, b) => a + b) / scores.length;
    const variance = scores.reduce((acc, score) => acc + Math.pow(score - mean, 2), 0) / scores.length;
    const stdDev = Math.sqrt(variance);
    
    // Consider stable if standard deviation is low, mean is above minimum, and confidence is high
    return stdDev < 6 && mean > this.config.minThreshold && avgConfidence > 60;
  }

  // Enhanced adaptive threshold with momentum
  private updateAdaptiveThreshold(): void {
    if (this.blurHistory.length < this.config.historySize) return;
    
    const recentMetrics = this.blurHistory.slice(-this.config.historySize);
    const weightedScores = recentMetrics.map(m => m.combinedScore * (m.confidence / 100));
    const totalWeight = recentMetrics.reduce((sum, m) => sum + (m.confidence / 100), 0);
    const weightedMean = weightedScores.reduce((a, b) => a + b) / Math.max(totalWeight, 1);
    
    const targetThreshold = Math.max(
      this.config.minThreshold,
      weightedMean * this.config.adaptiveWeight
    );
    
    // Apply momentum to prevent rapid threshold changes
    this.adaptiveThreshold = this.adaptiveThreshold * 0.7 + targetThreshold * 0.3;
  }

  // Enhanced sharpness detection
  isImageSharp(): boolean {
    if (this.blurHistory.length === 0) return false;
    
    this.updateAdaptiveThreshold();
    const latestMetrics = this.blurHistory[this.blurHistory.length - 1];
    
    const isAboveThreshold = latestMetrics.combinedScore > this.adaptiveThreshold;
    const hasHighConfidence = latestMetrics.confidence > 70;
    const isStable = this.areMetricsStable();
    const hasGoodIndividualScores = 
      latestMetrics.laplacianVariance > this.config.minThreshold * 1.5 &&
      latestMetrics.sobelVariance > this.config.minThreshold;
    
    return isAboveThreshold && hasHighConfidence && (isStable || hasGoodIndividualScores);
  }

  // Enhanced debug info
  getDebugInfo() {
    const latest = this.blurHistory[this.blurHistory.length - 1];
    return {
      currentMetrics: latest,
      adaptiveThreshold: this.adaptiveThreshold,
      isStable: this.areMetricsStable(),
      historyLength: this.blurHistory.length,
      performance: this.performanceMetrics,
      config: this.config
    };
  }

  // Performance optimization methods
  setDownsampleFactor(factor: number): void {
    this.config.downsampleFactor = Math.max(1, Math.min(4, factor));
  }

  enableROI(enabled: boolean): void {
    this.config.roiEnabled = enabled;
  }

  // Get performance metrics
  getPerformanceMetrics() {
    return { ...this.performanceMetrics };
  }

  getCurrentMetrics(): BlurMetrics | null {
    if (this.blurHistory.length === 0) return null;
    return this.blurHistory[this.blurHistory.length - 1];
  }

  getHistory(): BlurMetrics[] {
    return [...this.blurHistory];
  }

  reset(): void {
    this.blurHistory = [];
    this.adaptiveThreshold = this.config.minThreshold;
    this.performanceMetrics = {
      avgProcessingTime: 0,
      frameCount: 0,
      lastFrameTime: 0
    };
    // Clear buffers
    this.grayBuffer = undefined;
    this.gradientBuffer = undefined;
  }
}