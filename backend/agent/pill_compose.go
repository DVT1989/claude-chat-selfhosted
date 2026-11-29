package main

// Pixel work for the "kijkt mee" island, kept free of Windows calls so it can be tested (and rendered
// to PNG) on any OS. Every edge uses analytic anti-aliasing: coverage = signed distance to the edge,
// clamped to one pixel, so the pill outline, the photos, their rings and the dot are smooth at any size.

import (
	"image"
	"math"
)

const (
	stackStep = 0.68 // overlapping photos: each shows 68 % of its width (overlap 32 %)
	stackRing = 2    // ring in the island colour around each photo, px at 100 %
)

// disc: a round element on the island, drawn back to front. img nil + gdi: take what GDI drew there
// (the red button with its icon). ring: border in the island colour around it (overlapping photos).
type disc struct {
	cx, cy, r float64
	ring      float64
	a         float64 // opacity 0..1 (presence x content fade)
	img       *image.RGBA
	gdi       bool
	sq        [4]int // square GDI drew into (gdi only): outside the circle it shows the island colour
}

type pillDot struct {
	cx, cy, r float64
	col       [3]byte
	a         float64
}

// cover: coverage of a pixel by a shape whose signed distance (inside positive) at the pixel centre is d.
func cover(d float64) float64 {
	if d >= 0.5 {
		return 1
	}
	if d <= -0.5 {
		return 0
	}
	return d + 0.5
}

// composePill turns the BGRA buffer GDI drew into the final island: rounded outline, faint light rim,
// discs and dot. pix holds BGRA rows of width w. premul: premultiplied alpha for a layered window;
// otherwise edge pixels keep the full island colour (plain window cut by a region).
func composePill(pix []byte, w, h int, bg [3]byte, rim, content float64, discs []disc, dot pillDot, premul bool) {
	r := float64(h) / 2
	bb, bgc, br := float64(bg[2]), float64(bg[1]), float64(bg[0])
	for y := 0; y < h; y++ {
		fy := float64(y) + 0.5
		for x := 0; x < w; x++ {
			fx := float64(x) + 0.5
			o := (y*w + x) * 4
			cx := math.Max(r, math.Min(float64(w)-r, fx))
			d := r - math.Hypot(fx-cx, fy-r)
			cov := cover(d)
			if cov <= 0 {
				pix[o], pix[o+1], pix[o+2], pix[o+3] = 0, 0, 0, 0
				continue
			}
			gb, gg, gr := float64(pix[o]), float64(pix[o+1]), float64(pix[o+2]) // what GDI drew
			inSq := false
			for i := range discs {
				s := discs[i].sq
				if discs[i].gdi && x >= s[0] && x < s[2] && y >= s[1] && y < s[3] {
					inSq = true
				}
			}
			pb, pg, pr := bb, bgc, br
			if !inSq { // text: what GDI drew, faded with content
				pb, pg, pr = pb+(gb-pb)*content, pg+(gg-pg)*content, pr+(gr-pr)*content
			}
			for i := range discs {
				c := &discs[i]
				if c.a <= 0 {
					continue
				}
				dist := math.Hypot(fx-c.cx, fy-c.cy)
				if c.ring > 0 {
					if t := cover(c.r+c.ring-dist) * c.a; t > 0 {
						pb, pg, pr = pb+(bb-pb)*t, pg+(bgc-pg)*t, pr+(br-pr)*t
					}
				}
				t := cover(c.r-dist) * c.a
				if t <= 0 {
					continue
				}
				var ab, ag, ar float64
				if c.img != nil {
					ab, ag, ar = sampleDisc(c.img, c, fx, fy)
				} else {
					ab, ag, ar = gb, gg, gr
				}
				pb, pg, pr = pb+(ab-pb)*t, pg+(ag-pg)*t, pr+(ar-pr)*t
			}
			if rc := cover(d) - cover(d-rim); rc > 0 {
				t := 0.10 * rc
				pb, pg, pr = pb+(255-pb)*t, pg+(255-pg)*t, pr+(255-pr)*t
			}
			if dot.a > 0 {
				if t := cover(dot.r-math.Hypot(fx-dot.cx, fy-dot.cy)) * dot.a; t > 0 {
					pb, pg, pr = pb+(float64(dot.col[2])-pb)*t, pg+(float64(dot.col[1])-pg)*t, pr+(float64(dot.col[0])-pr)*t
				}
			}
			a := cov
			if !premul {
				a = 1
			}
			pix[o], pix[o+1], pix[o+2], pix[o+3] = byte(pb*a+0.5), byte(pg*a+0.5), byte(pr*a+0.5), byte(255*cov+0.5)
		}
	}
}

// sampleDisc: bilinear sample of the disc's image, stretched over the disc's square (it may be shrinking).
func sampleDisc(img *image.RGBA, c *disc, fx, fy float64) (float64, float64, float64) {
	n := img.Rect.Dx()
	u := (fx-(c.cx-c.r))/(2*c.r)*float64(n) - 0.5
	v := (fy-(c.cy-c.r))/(2*c.r)*float64(n) - 0.5
	x0, y0 := int(math.Floor(u)), int(math.Floor(v))
	ax, ay := u-float64(x0), v-float64(y0)
	cl := func(i int) int {
		if i < 0 {
			return 0
		}
		if i >= n {
			return n - 1
		}
		return i
	}
	px := func(x, y int) (float64, float64, float64) {
		o := cl(y)*img.Stride + cl(x)*4
		return float64(img.Pix[o+2]), float64(img.Pix[o+1]), float64(img.Pix[o])
	}
	b00, g00, r00 := px(x0, y0)
	b10, g10, r10 := px(x0+1, y0)
	b01, g01, r01 := px(x0, y0+1)
	b11, g11, r11 := px(x0+1, y0+1)
	lerp := func(a, b, t float64) float64 { return a + (b-a)*t }
	return lerp(lerp(b00, b10, ax), lerp(b01, b11, ax), ay),
		lerp(lerp(g00, g10, ax), lerp(g01, g11, ax), ay),
		lerp(lerp(r00, r10, ax), lerp(r01, r11, ax), ay)
}

// squareCrop: centre square of src as RGBA, pre-scaled to at most max px (kept per watcher, so each
// animation frame only scales a small image).
func squareCrop(src image.Image, max int) *image.RGBA {
	b := src.Bounds()
	side := b.Dx()
	if b.Dy() < side {
		side = b.Dy()
	}
	x0, y0 := b.Min.X+(b.Dx()-side)/2, b.Min.Y+(b.Dy()-side)/2
	sq := image.NewRGBA(image.Rect(0, 0, side, side))
	for y := 0; y < side; y++ {
		for x := 0; x < side; x++ {
			r, g, bl, _ := src.At(x0+x, y0+y).RGBA()
			o := y*sq.Stride + x*4
			sq.Pix[o], sq.Pix[o+1], sq.Pix[o+2], sq.Pix[o+3] = uint8(r>>8), uint8(g>>8), uint8(bl>>8), 255
		}
	}
	if side <= max {
		return sq
	}
	return scaleSquare(sq, max)
}

// scaleSquare: a square image to d x d. Down: exact area average (each source pixel weighted by how much
// of it falls in the target pixel), so photos stay smooth; up: bilinear.
func scaleSquare(src *image.RGBA, d int) *image.RGBA {
	n := src.Rect.Dx()
	out := image.NewRGBA(image.Rect(0, 0, d, d))
	if d <= 0 || n <= 0 {
		return out
	}
	if n < d {
		c := disc{cx: float64(d) / 2, cy: float64(d) / 2, r: float64(d) / 2}
		for y := 0; y < d; y++ {
			for x := 0; x < d; x++ {
				b, g, r := sampleDisc(src, &c, float64(x)+0.5, float64(y)+0.5)
				o := y*out.Stride + x*4
				out.Pix[o], out.Pix[o+1], out.Pix[o+2], out.Pix[o+3] = uint8(r+0.5), uint8(g+0.5), uint8(b+0.5), 255
			}
		}
		return out
	}
	// weights per target column/row: which source pixels and how much of each
	type span struct {
		i0 int
		w  []float64
	}
	s := float64(n) / float64(d)
	spans := make([]span, d)
	for i := 0; i < d; i++ {
		a, b := float64(i)*s, float64(i+1)*s
		i0, i1 := int(math.Floor(a)), int(math.Ceil(b))
		if i1 > n {
			i1 = n
		}
		sp := span{i0: i0}
		for k := i0; k < i1; k++ {
			lo, hi := math.Max(a, float64(k)), math.Min(b, float64(k+1))
			sp.w = append(sp.w, (hi-lo)/s)
		}
		spans[i] = sp
	}
	// horizontal pass into a float buffer (n rows x d cols), then vertical
	tmp := make([]float64, n*d*3)
	for y := 0; y < n; y++ {
		for x := 0; x < d; x++ {
			var r, g, b float64
			for k, wt := range spans[x].w {
				o := y*src.Stride + (spans[x].i0+k)*4
				r, g, b = r+float64(src.Pix[o])*wt, g+float64(src.Pix[o+1])*wt, b+float64(src.Pix[o+2])*wt
			}
			t := (y*d + x) * 3
			tmp[t], tmp[t+1], tmp[t+2] = r, g, b
		}
	}
	for y := 0; y < d; y++ {
		for x := 0; x < d; x++ {
			var r, g, b float64
			for k, wt := range spans[y].w {
				t := ((spans[y].i0+k)*d + x) * 3
				r, g, b = r+tmp[t]*wt, g+tmp[t+1]*wt, b+tmp[t+2]*wt
			}
			o := y*out.Stride + x*4
			out.Pix[o], out.Pix[o+1], out.Pix[o+2], out.Pix[o+3] = clamp8(r), clamp8(g), clamp8(b), 255
		}
	}
	return out
}

func clamp8(v float64) uint8 {
	if v <= 0 {
		return 0
	}
	if v >= 255 {
		return 255
	}
	return uint8(v + 0.5)
}

// stackGeometry: x of each photo in a row of overlapping photos of size av (step = visible part of a
// photo that has another one on top), each weighted by its presence e (0 = gone, 1 = fully there).
// Returns the offsets from the first photo's left edge and the row's total width.
func stackGeometry(av, step float64, e []float64) ([]float64, float64) {
	xs := make([]float64, len(e))
	x := 0.0
	for i, p := range e {
		xs[i] = x
		x += step * p
	}
	return xs, x + (av - step)
}
