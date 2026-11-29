package main

import (
	"image"
	"image/color"
	"image/png"
	"math"
	"os"
	"testing"
)

// TestPillRender renders the island to PNG (PILL_PNG=dir) to check edges by eye; always checks coverage.
func TestPillRender(t *testing.T) {
	photo := func(c1, c2 color.RGBA) *image.RGBA {
		src := image.NewRGBA(image.Rect(0, 0, 300, 300))
		for y := 0; y < 300; y++ {
			for x := 0; x < 300; x++ {
				k := float64(x+y) / 600
				src.Set(x, y, color.RGBA{uint8(float64(c1.R)*(1-k) + float64(c2.R)*k), uint8(float64(c1.G)*(1-k) + float64(c2.G)*k), uint8(float64(c1.B)*(1-k) + float64(c2.B)*k), 255})
			}
		}
		return squareCrop(src, 256)
	}
	ph := []*image.RGBA{photo(color.RGBA{220, 120, 90, 255}, color.RGBA{60, 40, 120, 255}), photo(color.RGBA{40, 160, 220, 255}, color.RGBA{250, 230, 90, 255}), photo(color.RGBA{90, 200, 120, 255}, color.RGBA{30, 30, 30, 255}), photo(color.RGBA{200, 200, 200, 255}, color.RGBA{120, 20, 20, 255})}
	bg := [3]byte{0x11, 0x0f, 0x10}
	for _, tc := range []struct {
		name    string
		scale   float64
		compact bool
		es      []float64
	}{{"c1-100", 1, true, []float64{1}}, {"c3-100", 1, true, []float64{1, 1, 1, 1}}, {"c3-leave", 1, true, []float64{1, 0.4, 1}}, {"f3-150", 1.5, false, []float64{1, 1, 1, 1}}, {"f1-125", 1.25, false, []float64{1}}} {
		h := int(math.Round(44 * tc.scale))
		in := int(math.Round(6 * tc.scale))
		if !tc.compact {
			h, in = int(math.Round(64*tc.scale)), int(math.Round(10*tc.scale))
		}
		av := h - 2*in
		n := len(tc.es)
		if n > 3 {
			n = 4
		}
		xs, sw := stackGeometry(float64(av), float64(av)*stackStep, tc.es[:n])
		w := in + int(math.Ceil(sw)) + int(14*tc.scale) + int(7*tc.scale) + int(16*tc.scale)
		if !tc.compact {
			w = int(300 * tc.scale)
		}
		pix := make([]byte, w*h*4)
		for i := 0; i < w*h; i++ {
			pix[i*4], pix[i*4+1], pix[i*4+2] = bg[2], bg[1], bg[0]
		}
		var discs []disc
		for i := n - 1; i >= 0; i-- {
			e := tc.es[i]
			discs = append(discs, disc{cx: float64(in) + xs[i] + float64(av)/2, cy: float64(h) / 2, r: float64(av) / 2 * (0.8 + 0.2*e), ring: 2 * tc.scale, a: e, img: scaleSquare(ph[i], av)})
		}
		bx := w - in - av
		if !tc.compact { // red square as GDI would draw it
			for y := (h - av) / 2; y < (h-av)/2+av; y++ {
				for x := bx; x < bx+av; x++ {
					o := (y*w + x) * 4
					pix[o], pix[o+1], pix[o+2] = 0x3A, 0x45, 0xFF
				}
			}
			discs = append(discs, disc{cx: float64(bx) + float64(av)/2, cy: float64(h) / 2, r: float64(av) / 2, a: 1, gdi: true, sq: [4]int{bx, (h - av) / 2, bx + av, (h-av)/2 + av}})
		}
		dot := pillDot{float64(w) - 16*tc.scale - 3.5*tc.scale, float64(h) / 2, 3.5 * tc.scale, [3]byte{0x30, 0xD1, 0x58}, 1}
		composePill(pix, w, h, bg, math.Max(1, tc.scale), 1, discs, dot, true)
		if pix[3] != 0 || pix[((h/2)*w+w/2)*4+3] != 255 {
			t.Fatalf("%s: corner or centre alpha wrong", tc.name)
		}
		if dir := os.Getenv("PILL_PNG"); dir != "" {
			// over a light and a dark backdrop, 4x nearest so the pixels are visible
			const k = 4
			out := image.NewRGBA(image.Rect(0, 0, w*k, h*k*2+8))
			for half, back := range []float64{235, 40} {
				for y := 0; y < h*k; y++ {
					for x := 0; x < w*k; x++ {
						o := ((y/k)*w + x/k) * 4
						a := float64(pix[o+3]) / 255
						c := func(v byte) uint8 { return uint8(float64(v) + back*(1-a)) }
						out.Set(x, y+half*(h*k+8), color.RGBA{c(pix[o+2]), c(pix[o+1]), c(pix[o]), 255})
					}
				}
			}
			f, _ := os.Create(dir + "/" + tc.name + ".png")
			_ = png.Encode(f, out)
			f.Close()
		}
	}
}
