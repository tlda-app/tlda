-- Handle .library and .locked on slide (# and ##) headings in RevealJS decks:
-- 1. .library on a # section heading propagates .library onto every child ##
--    heading under it until the next # heading. .library slides stay in the
--    Pandoc AST so Quarto builds their figures, math, tables, notes, and
--    data-source-line attributes into the HTML; the server's foldHiddenOnlySlides
--    marks them data-visibility="hidden" in normal presentation/publication views
--    while serving them rendered when ?_tldaLibrary=1 is requested.
-- 2. .locked on a # section heading marks the section and propagates .locked
--    (and data-locked="true") onto every child ## heading under it.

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
  local section_library = false
  local section_locked = false

  for _, block in ipairs(doc.blocks) do
    if block.t == "Header" and block.level == 1 then
      section_library = has_class(block, "library")
      section_locked = has_class(block, "locked")
      if section_locked then
        block.attributes["data-locked"] = "true"
      end
      out:insert(block)
    elseif block.t == "Header" and block.level == 2 then
      if section_library then
        add_class(block, "library")
      end
      local is_locked = section_locked or has_class(block, "locked")
      if is_locked then
        add_class(block, "locked")
        block.attributes["data-locked"] = "true"
      end
      out:insert(block)
    else
      out:insert(block)
    end
  end

  return pandoc.Pandoc(out, doc.meta)
end
