"""Draws pictures with text, reads them, paints over them and reads them again."""

import base64
import io
import json

import numpy as np
import pytest
from PIL import Image, ImageDraw, ImageFont

from image_masker import server
from image_masker.ocr import _correct, _side_to_find_text, read_text
from image_masker.paint import paint

FONT = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"


def draw(*lines, size=16, background="white", color="black"):
    """Each line is a list of (x, text)."""
    image = Image.new("RGB", (640, 40 * len(lines)), background)
    font = ImageFont.truetype(FONT, size)
    for i, line in enumerate(lines):
        for x, text in line:
            ImageDraw.Draw(image).text((x, 40 * i + 8), text, font=font, fill=color)
    return image


def encode(image, kind="PNG", **options):
    data = io.BytesIO()
    image.save(data, kind, **options)
    return base64.b64encode(data.getvalue()).decode()


def read(image):
    return read_text(np.asarray(image))


def test_words_have_their_place_in_text_and_picture():
    text, words = read(draw([(10, "Owner Ada Byte"), (400, "active")], [(10, "second line")]))

    # The far cell is on a line of its own.
    assert text == "Owner Ada Byte\nactive\nsecond line\n"
    shown = [text[word["start"] : word["end"]] for word in words]
    assert shown == ["Owner", "Ada", "Byte", "active", "second", "line"]
    boxes = [word["box"] for word in words]
    assert boxes[0][2] <= boxes[1][0] and boxes[1][2] <= boxes[2][0] < 200 < 390 < boxes[3][0]
    assert boxes[4][1] > boxes[0][3] - 10


def test_small_light_text_is_found_in_a_large_picture():
    # Labels of a dark diagram, drawn three times as large and made smaller, as a client does.
    image = Image.new("RGB", (3000, 3000), "#1f2020")
    canvas, font = ImageDraw.Draw(image), ImageFont.truetype(FONT, 21)
    places = [(x, y) for y in range(60, 2900, 180) for x in range(90, 2600, 510)]
    for x, y in places:
        canvas.rectangle((x - 9, y - 6, x + 246, y + 60), fill="#585858")
        canvas.text((x, y), "issued for", font=font, fill="#cccccc")
        canvas.text((x, y + 30), "Ada Byte", font=font, fill="#cccccc")
    text, _ = read(image.resize((1000, 1000), Image.Resampling.LANCZOS))

    assert text.count("Byte") == len(places)


def test_a_picture_is_not_enlarged_beyond_a_4k_screen():
    assert _side_to_find_text(300, 700) == 736
    assert _side_to_find_text(1080, 1920) == 2160
    assert _side_to_find_text(2160, 3840) == 2160
    assert _side_to_find_text(4000, 6000) == 4000


@pytest.mark.parametrize("colors", [("white", "black"), ("#1e1e1e", "#ce9178")])
def test_painting_replaces_the_word_and_nothing_else(colors):
    image = draw([(10, "Owner Ada called")], background=colors[0], color=colors[1])
    text, words = read(image)
    ada = next(word for word in words if text[word["start"] : word["end"]] == "Ada")
    painted = paint(image, [{"box": ada["box"], "text": "Bob"}])

    assert read(painted)[0] == "Owner Bob called\n"
    left, _, right, _ = ada["box"]
    before, after = np.asarray(image), np.asarray(painted)
    assert (before[:, :left] == after[:, :left]).all()
    assert (before[:, right + 5 :] == after[:, right + 5 :]).all()

    blank = paint(image, [{"box": ada["box"], "text": ""}])
    assert read(blank)[0].split() == ["Owner", "called"]


def test_a_zero_in_a_word_of_capitals_becomes_a_letter():
    assert _correct("DB_PASSW" + "0RD=x0Y") == "DB_PASSW" + "ORD=x0Y"
    for word in ("A100", "X00", "K8S0", "abc0def", "USB3.0", "2026"):
        assert _correct(word) == word


def test_look_alike_characters_are_corrected_in_addresses_only():
    assert _correct("1O.42.l2.3I") == ".".join(["10", "42", "12", "31"])
    assert _correct("oO:11:22:aB:cl:3S") == "00:11:22:aB:c1:35"
    assert _correct("Oslo.Is.So") == "Oslo.Is.So"
    assert _correct("I") == "I"


def test_the_new_file_has_no_metadata():
    exif = Image.Exif()
    exif[0x010E] = "taken at home"
    encoded = encode(draw([(10, "hello")]), "JPEG", exif=exif)
    assert b"taken at home" in base64.b64decode(encoded)

    body = json.dumps({"image": encoded, "words": []}).encode()
    answer = json.loads(server.answer_for("/paint", body))
    assert answer["media_type"] == "image/jpeg"
    assert b"taken at home" not in base64.b64decode(answer["image"])


def test_the_same_question_is_answered_from_memory(monkeypatch):
    body = json.dumps({"image": encode(draw([(10, "only once")]))}).encode()
    first = server.answer_for("/read", body)
    monkeypatch.setitem(server._ACTIONS, "/read", None)
    assert server.answer_for("/read", body) == first


def test_the_cache_forgets_what_was_not_used():
    cache = server.Cache(limit=10)
    cache.set(b"a", b"12345")
    cache.set(b"b", b"12345")
    cache.get(b"a")
    cache.set(b"c", b"12345")
    assert (cache.get(b"a"), cache.get(b"b"), cache.get(b"c")) == (b"12345", None, b"12345")


@pytest.mark.parametrize("data", ["", "bm90IGFuIGltYWdl", "%%%"])
def test_what_is_no_picture_is_refused(data):
    with pytest.raises(server.UnreadableImage):
        server.answer_for("/read", json.dumps({"image": data}).encode())
