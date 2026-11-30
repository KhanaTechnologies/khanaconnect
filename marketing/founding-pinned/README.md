# Founding partner pinned tiles + new pricing slide 5 (21 Nov 2026)

## Pinned tiles (top row of the Instagram grid)

`tile-1-left.png`, `tile-2-middle.png`, `tile-3-right.png`: 1080×1440 each (3:4, the shape of the profile grid). They are cut from `banner-full.png`; to change a word, edit `banner.html`, render it at 3240×1440 with headless Chrome and cut it into three again.

Each tile also works on its own in the feed: the headline, what you get, and how to claim a spot.

Post and pin order (Instagram shows the post you pinned last in the first slot, on the left):
1. Post the three tiles as three separate posts: right, then middle, then left.
2. Pin the right tile first, then the middle, then the left.
3. Check the profile. If the order is reversed, unpin all three and pin them again in the opposite order.

Instagram allows 3 pinned posts, so this set uses all three slots.

## Pricing carousel: new slide 5

The founding partner slide leaves the carousel (it becomes the pinned set), so slide 5 becomes "How to start". Paste the style block from `../recraft-batch-4-pricing.md`, then this scene:

```
Headline, two lines: "How to" / "start."
Dots: the 5th dot navy.
Card: title at the top left "Getting started". Under the line, three rows separated by thin light-gray lines, each with a simple thin black outline icon on the left and no prices: a chat-bubble icon and "Send us a WhatsApp", a pencil icon and "We plan your site with you", a rocket icon and "We build it and launch it". Nothing right-aligned in this card.
```

Fix on the current set: the "One monthly fee" slide has its 3rd dot navy, the same as "What changes as you grow". It should be the 2nd dot. Regenerate it with "Dots: the 2nd dot navy."

Caption line to add for the carousel's last slide: "Send us a WhatsApp on +27 76 635 6790. khanatechnologies.co.za"
