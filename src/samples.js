/*
 * 拼汐 PINXI — three locally drawn sample pictures.
 * No network, no bundled stock photos: the "Tide Studies" triptych is painted
 * on canvases so the workspace can be tried immediately.
 */
(function (root) {
  "use strict";

  function makeCanvas(width, height) {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    return canvas;
  }

  function linear(ctx, x0, y0, x1, y1, stops) {
    const gradient = ctx.createLinearGradient(x0, y0, x1, y1);
    for (const [offset, color] of stops) gradient.addColorStop(offset, color);
    return gradient;
  }

  function circle(ctx, x, y, r, fill) {
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fillStyle = fill;
    ctx.fill();
  }

  function glow(ctx, x, y, inner, outer, radius) {
    const g = ctx.createRadialGradient(x, y, 0, x, y, radius);
    g.addColorStop(0, inner);
    g.addColorStop(1, outer);
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.fill();
  }

  function seeded(seed) {
    let value = seed >>> 0;
    return function random() {
      value = (value * 1664525 + 1013904223) >>> 0;
      return value / 4294967296;
    };
  }

  function paintWide() {
    const canvas = makeCanvas(1600, 900);
    const ctx = canvas.getContext("2d");
    const W = 1600;
    const H = 900;
    const horizon = 566;
    const random = seeded(1618);

    ctx.fillStyle = linear(ctx, 0, 0, 0, horizon, [
      [0, "#0B1D3D"],
      [0.24, "#163E68"],
      [0.48, "#3A7890"],
      [0.67, "#D28A83"],
      [0.83, "#F8B57F"],
      [1, "#FFE1AE"],
    ]);
    ctx.fillRect(0, 0, W, horizon);

    // Fine paper-grain dots keep the sky from feeling like a flat gradient.
    for (let i = 0; i < 620; i += 1) {
      const sx = random() * W;
      const sy = random() * horizon * 0.68;
      const alpha = (0.07 + random() * 0.19) * (1 - sy / (horizon * 0.9));
      circle(ctx, sx, sy, 0.5 + random() * 1.2, `rgba(255, 235, 205, ${alpha.toFixed(3)})`);
    }

    glow(ctx, 1090, 470, "rgba(255, 214, 151, 0.5)", "rgba(255, 184, 126, 0)", 480);
    glow(ctx, 1090, 470, "rgba(255, 241, 204, 0.58)", "rgba(255, 205, 144, 0)", 205);
    const sun = ctx.createLinearGradient(0, 338, 0, 590);
    sun.addColorStop(0, "#FFF6D8");
    sun.addColorStop(0.58, "#FFE3A5");
    sun.addColorStop(1, "#FFBF7A");
    circle(ctx, 1090, 470, 112, sun);

    // Thin, slow cloud bands.
    const bands = [
      { y: 252, x: 160, w: 590, h: 24, color: "rgba(112, 160, 187, 0.24)" },
      { y: 288, x: 510, w: 470, h: 15, color: "rgba(163, 190, 204, 0.24)" },
      { y: 345, x: 740, w: 560, h: 22, color: "rgba(255, 208, 189, 0.26)" },
      { y: 386, x: 955, w: 390, h: 13, color: "rgba(255, 228, 198, 0.34)" },
      { y: 330, x: 70, w: 380, h: 31, color: "rgba(75, 125, 164, 0.22)" },
      { y: 425, x: 240, w: 500, h: 17, color: "rgba(255, 180, 165, 0.24)" },
    ];
    for (const band of bands) {
      ctx.save();
      ctx.filter = "blur(1.2px)";
      const g = ctx.createLinearGradient(band.x, 0, band.x + band.w, 0);
      g.addColorStop(0, "rgba(255,255,255,0)");
      g.addColorStop(0.25, band.color);
      g.addColorStop(0.75, band.color);
      g.addColorStop(1, "rgba(255,255,255,0)");
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.ellipse(band.x + band.w / 2, band.y, band.w / 2, band.h / 2, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    // Distant seabirds, only a few.
    ctx.strokeStyle = "rgba(14, 35, 58, 0.72)";
    ctx.lineCap = "round";
    for (const [bx, by, s] of [
      [480, 366, 10],
      [525, 342, 8],
      [553, 377, 6],
      [1420, 318, 8],
      [1382, 343, 6],
    ]) {
      ctx.lineWidth = Math.max(1.5, s * 0.22);
      ctx.beginPath();
      ctx.moveTo(bx - s, by + s * 0.18);
      ctx.quadraticCurveTo(bx - s * 0.42, by - s * 0.52, bx, by);
      ctx.quadraticCurveTo(bx + s * 0.42, by - s * 0.52, bx + s, by + s * 0.18);
      ctx.stroke();
    }

    // Sea.
    ctx.fillStyle = linear(ctx, 0, horizon, 0, H, [
      [0, "#3F8C99"],
      [0.16, "#1E667F"],
      [0.55, "#0E405E"],
      [1, "#081C36"],
    ]);
    ctx.fillRect(0, horizon, W, H - horizon);

    // Haze on the horizon line.
    ctx.fillStyle = linear(ctx, 0, horizon - 8, 0, horizon + 26, [
      [0, "rgba(255, 221, 179, 0)"],
      [0.4, "rgba(255, 221, 179, 0.52)"],
      [1, "rgba(255, 221, 179, 0)"],
    ]);
    ctx.fillRect(0, horizon - 8, W, 34);

    // Sun path on water.
    ctx.save();
    ctx.globalCompositeOperation = "screen";
    for (let i = 0; i < 31; i += 1) {
      const t = i / 30;
      const y = horizon + 10 + t * t * 300 + t * 18;
      const spread = 30 + t * 140;
      const width = (22 + random() * 55) * (0.45 + t * 1.25);
      const alpha = (0.62 - t * 0.38) * (0.65 + random() * 0.35);
      ctx.fillStyle = `rgba(${255}, ${196 - Math.round(t * 38)}, ${127 + Math.round(t * 29)}, ${alpha.toFixed(3)})`;
      ctx.beginPath();
      ctx.roundRect(1090 - spread + (random() - 0.5) * 62 - width / 2, y, width, 2.2 + t * 3.8, 3);
      ctx.fill();
    }
    ctx.restore();

    // Long swells.
    for (let row = 0; row < 13; row += 1) {
      const y = horizon + 38 + row * 25;
      const alpha = 0.08 + row * 0.018;
      ctx.strokeStyle = `rgba(150, 224, 218, ${alpha.toFixed(3)})`;
      ctx.lineWidth = 1.2 + row * 0.2;
      ctx.beginPath();
      for (let x = -40; x <= W + 40; x += 20) {
        const wave =
          Math.sin(x * 0.011 + row * 0.9) * (2 + row * 0.75) +
          Math.sin(x * 0.024 - row * 1.4) * 1.4;
        if (x === -40) ctx.moveTo(x, y + wave);
        else ctx.lineTo(x, y + wave);
      }
      ctx.stroke();
    }

    // A rolling foreground wave, drawn as layered translucent ribbons.
    const ribbonBack = linear(ctx, 0, 560, 500, 900, [
      [0, "#0C3149"],
      [1, "#0E4F69"],
    ]);
    ctx.fillStyle = ribbonBack;
    ctx.beginPath();
    ctx.moveTo(-40, 900);
    ctx.lineTo(-40, 646);
    ctx.bezierCurveTo(140, 580, 280, 654, 392, 740);
    ctx.bezierCurveTo(488, 812, 606, 782, 710, 900);
    ctx.closePath();
    ctx.fill();
    ctx.strokeStyle = "rgba(255, 200, 146, 0.34)";
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(-40, 646);
    ctx.bezierCurveTo(140, 580, 280, 654, 392, 740);
    ctx.stroke();

    ctx.fillStyle = linear(ctx, 0, 690, 760, 900, [
      [0, "rgba(27, 114, 133, 0)"],
      [1, "rgba(35, 139, 151, 0.8)"],
    ]);
    ctx.beginPath();
    ctx.moveTo(-40, 900);
    ctx.bezierCurveTo(180, 770, 318, 786, 482, 900);
    ctx.closePath();
    ctx.fill();

    // Right-hand glassy wave crest.
    ctx.fillStyle = linear(ctx, 1100, 650, 1600, 900, [
      [0, "rgba(16, 68, 94, 0.1)"],
      [1, "rgba(8, 38, 64, 0.95)"],
    ]);
    ctx.beginPath();
    ctx.moveTo(1600, 900);
    ctx.lineTo(1600, 728);
    ctx.bezierCurveTo(1480, 684, 1340, 746, 1240, 820);
    ctx.bezierCurveTo(1170, 872, 1080, 900, 1000, 900);
    ctx.closePath();
    ctx.fill();
    ctx.strokeStyle = "rgba(132, 231, 222, 0.29)";
    ctx.lineWidth = 2.6;
    ctx.beginPath();
    ctx.moveTo(1600, 728);
    ctx.bezierCurveTo(1480, 684, 1340, 746, 1240, 820);
    ctx.stroke();

    // Sparse glints.
    for (let i = 0; i < 25; i += 1) {
      const x = random() * W;
      const y = horizon + 18 + random() * 250;
      circle(ctx, x, y, 0.7 + random() * 1.3, `rgba(198, 244, 236, ${(0.12 + random() * 0.22).toFixed(3)})`);
    }
    return canvas;
  }

  function paintWarmSquare() {
    const canvas = makeCanvas(800, 800);
    const ctx = canvas.getContext("2d");
    const random = seeded(2801);

    ctx.fillStyle = linear(ctx, 0, 0, 0, 800, [
      [0, "#30234F"],
      [0.26, "#733B70"],
      [0.53, "#D55F71"],
      [0.8, "#FFAA7A"],
      [1, "#FFD8A2"],
    ]);
    ctx.fillRect(0, 0, 800, 800);

    for (let i = 0; i < 180; i += 1) {
      const x = random() * 800;
      const y = random() * 520;
      circle(ctx, x, y, 0.5 + random(), `rgba(255, 230, 205, ${(0.04 + random() * 0.14).toFixed(3)})`);
    }

    glow(ctx, 510, 358, "rgba(255, 232, 184, 0.64)", "rgba(255, 187, 145, 0)", 330);
    const sun = ctx.createLinearGradient(0, 218, 0, 505);
    sun.addColorStop(0, "#FFF5D9");
    sun.addColorStop(0.55, "#FFDDA9");
    sun.addColorStop(1, "#FFB077");
    circle(ctx, 510, 358, 146, sun);

    // Soft streaks of cirrus.
    ctx.save();
    ctx.strokeStyle = "rgba(255, 214, 190, 0.32)";
    ctx.lineCap = "round";
    ctx.lineWidth = 6;
    for (const [x1, y1, x2, y2, w] of [
      [70, 176, 320, 137, 9],
      [110, 211, 260, 189, 4],
      [55, 312, 230, 281, 6],
      [540, 172, 715, 151, 4],
      [606, 227, 750, 205, 7],
    ]) {
      ctx.lineWidth = w;
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.quadraticCurveTo((x1 + x2) / 2, y1 - 18, x2, y2);
      ctx.stroke();
    }
    ctx.restore();

    // Rose dunes in three depths.
    ctx.fillStyle = linear(ctx, 0, 390, 0, 650, [
      [0, "#EE8B83"],
      [1, "#A7446E"],
    ]);
    ctx.beginPath();
    ctx.moveTo(0, 505);
    ctx.bezierCurveTo(158, 416, 266, 498, 388, 562);
    ctx.bezierCurveTo(504, 622, 646, 524, 800, 456);
    ctx.lineTo(800, 800);
    ctx.lineTo(0, 800);
    ctx.closePath();
    ctx.fill();
    ctx.strokeStyle = "rgba(255, 225, 190, 0.55)";
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(0, 505);
    ctx.bezierCurveTo(158, 416, 266, 498, 388, 562);
    ctx.bezierCurveTo(504, 622, 646, 524, 800, 456);
    ctx.stroke();

    ctx.fillStyle = linear(ctx, 0, 520, 0, 800, [
      [0, "#A2476E"],
      [1, "#642D59"],
    ]);
    ctx.beginPath();
    ctx.moveTo(0, 642);
    ctx.bezierCurveTo(190, 526, 350, 634, 514, 686);
    ctx.bezierCurveTo(640, 726, 726, 690, 800, 654);
    ctx.lineTo(800, 800);
    ctx.lineTo(0, 800);
    ctx.closePath();
    ctx.fill();
    ctx.strokeStyle = "rgba(255, 183, 148, 0.42)";
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(0, 642);
    ctx.bezierCurveTo(190, 526, 350, 634, 514, 686);
    ctx.bezierCurveTo(640, 726, 726, 690, 800, 654);
    ctx.stroke();

    ctx.fillStyle = linear(ctx, 0, 662, 0, 800, [
      [0, "#512952"],
      [1, "#2B2145"],
    ]);
    ctx.beginPath();
    ctx.moveTo(0, 747);
    ctx.bezierCurveTo(156, 690, 254, 778, 430, 762);
    ctx.bezierCurveTo(578, 749, 677, 706, 800, 724);
    ctx.lineTo(800, 800);
    ctx.lineTo(0, 800);
    ctx.closePath();
    ctx.fill();
    ctx.strokeStyle = "rgba(255, 168, 134, 0.26)";
    ctx.lineWidth = 2.4;
    ctx.beginPath();
    ctx.moveTo(0, 747);
    ctx.bezierCurveTo(156, 690, 254, 778, 430, 762);
    ctx.bezierCurveTo(578, 749, 677, 706, 800, 724);
    ctx.stroke();

    // Wind-carved contour lines across the sand.
    ctx.lineCap = "round";
    for (let i = 0; i < 9; i += 1) {
      const y = 552 + i * 24;
      ctx.strokeStyle = `rgba(255, 205, 167, ${(0.16 - i * 0.013).toFixed(3)})`;
      ctx.lineWidth = 1.3;
      ctx.beginPath();
      ctx.moveTo(-10, y + 12);
      ctx.bezierCurveTo(218, y - 68, 338, y + 42, 520, y + 62);
      ctx.bezierCurveTo(620, y + 76, 720, y + 22, 810, y + 6);
      ctx.stroke();
    }
    return canvas;
  }

  function paintCoolSquare() {
    const canvas = makeCanvas(800, 800);
    const ctx = canvas.getContext("2d");
    const random = seeded(7741);
    const horizon = 426;

    ctx.fillStyle = linear(ctx, 0, 0, 0, horizon + 30, [
      [0, "#071C38"],
      [0.34, "#0B405D"],
      [0.75, "#176D80"],
      [1, "#94C8B6"],
    ]);
    ctx.fillRect(0, 0, 800, 800);

    for (let i = 0; i < 220; i += 1) {
      const x = random() * 800;
      const y = random() * 310;
      const alpha = (0.1 + random() * 0.54) * (1 - y / 390);
      circle(ctx, x, y, 0.55 + random() * 1.25, `rgba(195, 247, 225, ${alpha.toFixed(3)})`);
    }

    glow(ctx, 518, 265, "rgba(255, 231, 186, 0.45)", "rgba(141, 234, 211, 0)", 275);
    const moon = ctx.createLinearGradient(0, 158, 0, 374);
    moon.addColorStop(0, "#FFF8DE");
    moon.addColorStop(0.6, "#FFE3AF");
    moon.addColorStop(1, "#FFC08D");
    circle(ctx, 518, 265, 109, moon);

    // Sea surface.
    ctx.fillStyle = linear(ctx, 0, horizon, 0, 800, [
      [0, "#10657A"],
      [0.24, "#0B506B"],
      [0.62, "#083550"],
      [1, "#051D35"],
    ]);
    ctx.fillRect(0, horizon, 800, 800 - horizon);

    // Moon path.
    ctx.save();
    ctx.globalCompositeOperation = "screen";
    for (let i = 0; i < 24; i += 1) {
      const t = i / 23;
      const y = horizon + 10 + t * t * 210 + t * 22;
      const spread = 22 + t * 96;
      const w = 15 + random() * 48;
      ctx.fillStyle = `rgba(${255}, ${223 - Math.round(t * 46)}, ${172 + Math.round(t * 30)}, ${(0.53 - t * 0.34).toFixed(3)})`;
      ctx.beginPath();
      ctx.roundRect(518 - spread + (random() - 0.5) * 35 - w / 2, y, w, 1.8 + t * 2.4, 2);
      ctx.fill();
    }
    ctx.restore();

    // A large curled swell.
    ctx.fillStyle = linear(ctx, 0, 472, 520, 800, [
      [0, "rgba(34, 156, 158, 0.74)"],
      [0.6, "rgba(12, 103, 124, 0.88)"],
      [1, "rgba(6, 50, 79, 0.96)"],
    ]);
    ctx.beginPath();
    ctx.moveTo(0, 618);
    ctx.bezierCurveTo(102, 500, 233, 458, 345, 526);
    ctx.bezierCurveTo(440, 582, 398, 690, 512, 709);
    ctx.bezierCurveTo(618, 726, 704, 653, 800, 582);
    ctx.lineTo(800, 800);
    ctx.lineTo(0, 800);
    ctx.closePath();
    ctx.fill();

    ctx.strokeStyle = "rgba(180, 245, 224, 0.64)";
    ctx.lineWidth = 4;
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.moveTo(0, 618);
    ctx.bezierCurveTo(102, 500, 233, 458, 345, 526);
    ctx.bezierCurveTo(440, 582, 398, 690, 512, 709);
    ctx.stroke();

    // Foam bubbles clustered near the curl.
    for (let i = 0; i < 34; i += 1) {
      const angle = random() * Math.PI * 1.2 - 0.1;
      const radius = 32 + random() * 130;
      const x = 280 + Math.cos(angle) * radius + random() * 65;
      const y = 548 + Math.sin(angle) * radius * 0.62;
      const r = 1 + random() * 4.3;
      ctx.strokeStyle = `rgba(208, 249, 233, ${(0.18 + random() * 0.52).toFixed(3)})`;
      ctx.lineWidth = 1 + random() * 1.4;
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.stroke();
    }

    // Foreground glass wave on the right.
    ctx.fillStyle = linear(ctx, 450, 578, 800, 800, [
      [0, "rgba(22, 124, 137, 0.54)"],
      [0.55, "rgba(8, 72, 99, 0.9)"],
      [1, "rgba(4, 39, 67, 0.98)"],
    ]);
    ctx.beginPath();
    ctx.moveTo(428, 800);
    ctx.bezierCurveTo(522, 688, 604, 690, 688, 738);
    ctx.bezierCurveTo(738, 766, 778, 765, 800, 752);
    ctx.lineTo(800, 800);
    ctx.closePath();
    ctx.fill();
    ctx.strokeStyle = "rgba(130, 238, 215, 0.45)";
    ctx.lineWidth = 2.8;
    ctx.beginPath();
    ctx.moveTo(428, 800);
    ctx.bezierCurveTo(522, 688, 604, 690, 688, 738);
    ctx.bezierCurveTo(738, 766, 778, 765, 800, 752);
    ctx.stroke();

    // Fine ripple threads.
    for (let i = 0; i < 12; i += 1) {
      const y = 578 + i * 18;
      ctx.strokeStyle = `rgba(136, 228, 215, ${(0.15 - i * 0.009).toFixed(3)})`;
      ctx.lineWidth = 1.1;
      ctx.beginPath();
      for (let x = -20; x <= 840; x += 16) {
        const offset = Math.sin(x * 0.019 + i * 0.5) * (1.4 + i * 0.18);
        if (x === -20) ctx.moveTo(x, y + offset);
        else ctx.lineTo(x, y + offset);
      }
      ctx.stroke();
    }
    return canvas;
  }

  function encodePng(canvas, name) {
    return new Promise((resolve, reject) => {
      canvas.toBlob((blob) => {
        if (!blob) {
          reject(new Error(`无法生成示例 ${name}`));
          return;
        }
        resolve(new File([blob], name, { type: "image/png" }));
      }, "image/png");
    });
  }

  async function createSamples() {
    const wide = await encodePng(paintWide(), "潮汐·暮色.png");
    const warm = await encodePng(paintWarmSquare(), "潮汐·赤砂.png");
    const cool = await encodePng(paintCoolSquare(), "潮汐·碧浪.png");
    return [
      { file: wide, placement: { x: 0, y: 0 } },
      { file: warm, placement: { x: 0, y: 900 } },
      { file: cool, placement: { x: 800, y: 900 } },
    ];
  }

  root.PinxiSamples = { createSamples };
})(typeof globalThis !== "undefined" ? globalThis : this);
