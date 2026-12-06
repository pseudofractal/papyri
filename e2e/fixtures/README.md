# PDF fixtures

`paged.typ` is the source of the two-page `paged.pdf` fixture. Regenerate it with the locked development shell:

```sh
typst compile --ignore-system-fonts e2e/fixtures/paged.typ e2e/fixtures/paged.pdf
```

`scripted.pdf` and `protected.pdf` derive from that PDF using pypdf 6.20.0. They test ignored PDF JavaScript and password entry; the fixture password is `papyri-test-password`. pypdf is a fixture-generation tool, not an application or test-runtime dependency:

```python
from pypdf import PdfReader, PdfWriter

reader = PdfReader("e2e/fixtures/paged.pdf")
writer = PdfWriter(clone_from=reader)
writer.add_js("globalThis.__pdfScriptRan = true; app.alert('PDF scripts must stay disabled');")
writer.write("e2e/fixtures/scripted.pdf")
writer = PdfWriter(clone_from=reader)
writer.encrypt("papyri-test-password")
writer.write("e2e/fixtures/protected.pdf")
writer = PdfWriter()
for _ in range(200):
    writer.add_page(reader.pages[0])
writer.write("e2e/fixtures/many-pages.pdf")
```

# Image fixtures

`images/sample.{png,jpg,webp}` are the same 320×200 gradient, and `images/sample.gif` is an animation of the same size. They are generated with ImageMagick:

```sh
cd e2e/fixtures/images
magick -size 320x200 gradient:'#89b4fa-#f5c2e7' -strip sample.png
magick sample.png -quality 90 -strip sample.jpg
magick sample.png -quality 90 -strip sample.webp
magick -delay 60 -loop 0 -size 320x200 xc:'#89b4fa' xc:'#a6e3a1' xc:'#f38ba8' -strip sample.gif
```

`sample.gif` is an animated three-frame loop, so the tests and manual checks can confirm that GIFs animate. The other three formats are single frames.

`images/diagram.svg` contains a script that sets the host document title. Image previews must not run it, so the E2E test checks that the title is unchanged.
