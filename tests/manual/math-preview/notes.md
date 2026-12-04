# Editor math preview: manual check

Open this file in the source editor, turn **live preview off** (the "Hide live
preview" button), then move the cursor into each formula. A math preview box
should appear above the editor, and disappear when the cursor leaves the math.

## Inline math

Einstein's relation is $E = mc^2$, and a sum looks like $\sum_{k=1}^{n} k = \frac{n(n+1)}{2}$.

## Display math

$$
\int_0^\infty e^{-x^2}\,dx = \frac{\sqrt{\pi}}{2}
$$

## Incomplete math while typing

Type a fraction and leave it open, for example `$$\frac{1}{2`. The preview
should auto-close the delimiter and show a repair chip instead of an error.

$$\frac{1}{2}

## Plain text

Moving the cursor here should hide the math preview box.
