-- Handle .library and .locked on slide (# and ##) headings in RevealJS decks:
-- 1. .library on a # section heading hides that section and every slide under it
--    until the next # heading. .library on a ## heading hides that slide.
--    Hidden Divs (::: {.hidden}) inside an omitted slide are preserved and
--    carried forward so deck-wide setup/macros never vanish.
-- 2. .locked on a # section heading marks the section and propagates .locked
--    (and data-locked="true") onto every child ## heading under it.
--
-- Note: Quarto 1.9's built-in visibility="hidden" filter deletes child slide
-- <section> tags after wrapping level-1 sections, leaving an empty <section>
-- wrapper that Reveal.js renders and counts as a blank slide. Dropping .library
-- slide regions directly in the AST avoids empty wrappers in standalone builds.

local function has_class(el, name)
  return el.classes and el.classes:includes(name)
end

local function add_class(el, name)
  if not el.classes:includes(name) then
    el.classes:insert(name)
  end
end

function Pandoc(doc)
  local out = pandoc.List()
  local carried_hidden = pandoc.List()
  local section_library = false
  local section_locked = false
  local slide_library = false

  for _, block in ipairs(doc.blocks) do
    if block.t == "Header" and block.level == 1 then
      section_library = has_class(block, "library")
      section_locked = has_class(block, "locked")
      slide_library = section_library
      if not slide_library then
        if section_locked then
          block.attributes["data-locked"] = "true"
        end
        out:insert(block)
        if #carried_hidden > 0 then
          out:extend(carried_hidden)
          carried_hidden = pandoc.List()
        end
      end
    elseif block.t == "Header" and block.level == 2 then
      slide_library = section_library or has_class(block, "library")
      local is_locked = section_locked or has_class(block, "locked")
      if not slide_library then
        if is_locked then
          add_class(block, "locked")
          block.attributes["data-locked"] = "true"
        end
        out:insert(block)
        if #carried_hidden > 0 then
          out:extend(carried_hidden)
          carried_hidden = pandoc.List()
        end
      end
    else
      if slide_library then
        if block.t == "Div" and has_class(block, "hidden") then
          carried_hidden:insert(block)
        end
      else
        out:insert(block)
      end
    end
  end

  if #carried_hidden > 0 then
    out:extend(carried_hidden)
  end

  return pandoc.Pandoc(out, doc.meta)
end
