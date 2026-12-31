// The names highlight.js knows a language by (its own name and its aliases), so a
// host can tell a known language without loading the library. A test compares
// both lists with the installed library.

/**
 * Languages in highlight.js's common set, drawn the same by it and the whole
 * library. Perl is in that set too, but its templates need a grammar that isn't.
 */
export const COMMON_LANGS: ReadonlySet<string> = new Set(`
  atom bash c c# c++ cc cjs console cpp cs csharp css cts cxx diff gemspec go golang gql graphql gyp h h++ hh hpp
  html hxx ini ipython irb java javascript js json json5 jsonc jsp jsx kotlin kt ktm kts ktx less lua mak make
  makefile markdown md mjs mk mkd mkdown mm mts obj-c obj-c++ objc objective-c++ objectivec patch php php-template
  plaintext plist pluto podspec py pycon python python-repl r rb rs rss ruby rust scss sh shell shellsession sql
  svg swift text thor toml ts tsx txt typescript vb vbnet wasm wsf xhtml xjb xml xsd xsl yaml yml zsh
`.trim().split(/\s+/));

/** The languages only the whole library has. */
export const OTHER_LANGS: ReadonlySet<string> = new Set(`
  1c abnf accesslog actionscript ada ado adoc ahk angelscript apache apacheconf applescript arcade arduino arm
  armasm as asc asciidoc aspectj autohotkey autoit avrasm awk axapta basic bat batch bf bind bnf brainfuck cal
  capnp capnproto ceylon clean clj clojure clojure-repl cls cmake cmake.in cmd coffee coffeescript coq cos cr
  craftcms crm crmsh crystal cson csp d dart dcl delphi desktop dfm django dns do docker dockerfile dos dpr
  dsconfig dst dts dust ebnf edn elixir elm erb erl erlang erlang-repl ex excel exs f# f90 f95 feature fix flix
  fortran freedesktop fs fsharp gams gauss gcode gherkin glsl gml gms golo gradle graph groovy gss haml handlebars
  haskell haxe hbs hs hsp html.handlebars html.hbs htmlbars http https hx hy hylang i7 iced icl inform7 ino
  instances irpf90 isbl jboss-cli jinja jldoctest julia julia-repl k kdb lasso lassoscript latex ldif leaf lisp
  livecodeserver livescript llvm ls lsl m mathematica matlab maxima mel mercury mikrotik mips mipsasm mizar ml mma
  mojolicious monkey moo moon moonscript n1ql nc nestedtext nginx nginxconf nim nix nixos node-repl nsis nt ocaml
  openscad osascript oxygene p21 parser3 pas pascal pb pbi pcmk pde perl pf pf.conf pgsql pl pm pony postgres
  postgresql powershell pp processing profile prolog properties proto protobuf ps ps1 puppet purebasic pwsh q qml
  qt re reasonml rib roboconf routeros rsl ruleslanguage sas scad scala scheme sci scilab scm smali smalltalk sml
  sqf st stan stanfuncs stata step step21 stp styl stylus subunit sv svh systemd taggerscript tao tap tcl tex
  thrift tk tp twig v vala vbs vbscript vbscript-html verilog vhdl vim wildfly-cli wl wren x++ x86asm xl xls xlsx
  xpath xq xqm xquery zep zephir zone
`.trim().split(/\s+/));
