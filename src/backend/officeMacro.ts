import { escapeXmlTextAndQuotes } from '../domain/xmlEscape';
import type { SheetEdit } from '../domain/sheets';

/**
 * The lines of LibreOffice's own macro language that do the work. A run reads its job from a small file beside the
 * macro:
 * the file to open, where to put the PDF (or "-" for none), where to write the list of
 * tracked changes (or "-" for none), and the document's own name, which its file-name fields are set to
 * (`NameFields`). It opens the file out of sight; writes the list if asked; writes the PDF, which shows a
 * document's tracked changes as markup (a document with none is unchanged). When converting a Word file, the second
 * small file reports "ok" followed by the tracked change and comment counts, then comment text for search.
 *
 * The list is one line per thing, fields separated by tabs: "N" and the number of tracked changes; "C", kind, author,
 * time and words for each change or comment; and after the changes of a paragraph, "P" with the paragraph as it was
 * and as it is.
 */
const BASIC = String.raw`
Dim gType As String, gBy As String, gAt As String, gText As String

Sub Run
  On Error GoTo Failed
  Dim ps As Object, sfa As Object, tin As Object, doc As Object, d As Object
  Dim userUrl As String, src As String, out As String, list As String, shown As String, note As String
  Dim filter As String, had As Long
  ps = createUnoService("com.sun.star.util.PathSubstitution")
  userUrl = ps.getSubstituteVariableValue("$(user)")
  sfa = createUnoService("com.sun.star.ucb.SimpleFileAccess")
  tin = createUnoService("com.sun.star.io.TextInputStream")
  tin.setInputStream(sfa.openFileRead(userUrl & "/punchlist-job.txt"))
  tin.setEncoding("UTF-8")
  src = tin.readLine()
  out = tin.readLine()
  list = tin.readLine()
  shown = tin.readLine()
  tin.closeInput()
  Dim a(0) As New com.sun.star.beans.PropertyValue
  a(0).Name = "Hidden"
  a(0).Value = True
  doc = StarDesktop.loadComponentFromURL(src, "_blank", 0, a())
  filter = "writer_pdf_Export"
  If doc.supportsService("com.sun.star.presentation.PresentationDocument") Then filter = "impress_pdf_Export"
  If doc.supportsService("com.sun.star.sheet.SpreadsheetDocument") Then filter = "calc_pdf_Export"
  If doc.supportsService("com.sun.star.drawing.DrawingDocument") Then filter = "draw_pdf_Export"
  note = "ok"
  If doc.supportsService("com.sun.star.text.TextDocument") Then
    had = doc.Redlines.Count
    If Left(list, 1) <> "-" Then ListChanges doc, sfa, list
    note = "ok " & had
    If Left(out, 1) <> "-" Then
      NameFields doc, shown
      note = note & " " & CommentIndex(doc)
    End If
  End If
  If Left(out, 1) <> "-" And (filter = "impress_pdf_Export" Or filter = "draw_pdf_Export") Then
    NameShapes doc.DrawPages, shown
    NameShapes doc.MasterPages, shown
  End If
  If Left(out, 1) <> "-" Then
    Dim f(0) As New com.sun.star.beans.PropertyValue
    f(0).Name = "FilterName"
    f(0).Value = filter
    doc.storeToURL(out, f())
  End If
  doc.close(True)
  Done note, userUrl, sfa
  Exit Sub
Failed:
  Done "failed: " & Error$, userUrl, sfa
End Sub

' A field that prints the file's name would print the copy's: each is set to the document's own name, without its
' extension where the field leaves that out. One that prints the folder as well, or alone, prints the name, or nothing:
' the folder would be a place on this PC. A field its author had already fixed to some words is left as it is.
Function NameFor(f As Object, shown As String) As String
  Dim i As Long
  NameFor = shown
  If f.FileFormat = 1 Then NameFor = ""
  If f.FileFormat = 2 Then
    For i = Len(shown) To 2 Step -1
      If Mid(shown, i, 1) = "." Then
        NameFor = Left(shown, i - 1)
        Exit For
      End If
    Next i
  End If
End Function

Sub NameFields(doc As Object, shown As String)
  Dim e As Object, f As Object
  doc.RecordChanges = False
  e = doc.getTextFields().createEnumeration()
  Do While e.hasMoreElements()
    f = e.nextElement()
    If f.supportsService("com.sun.star.text.TextField.FileName") Then
      If Not f.IsFixed Then
        f.IsFixed = True
        f.CurrentPresentation = NameFor(f, shown)
      End If
    End If
  Loop
End Sub

' the same for a presentation or drawing, where fields sit in the text of each shape, on slides and on their masters;
' there a field cannot be set, so the words take its place
Sub NameShapes(pages As Object, shown As String)
  On Error Resume Next
  Dim i As Long, j As Long, sh As Object, pe As Object, te As Object, t As Object
  For i = 0 To pages.Count - 1
    For j = 0 To pages.getByIndex(i).Count - 1
      sh = pages.getByIndex(i).getByIndex(j)
      If sh.supportsService("com.sun.star.drawing.Text") Then
        pe = sh.createEnumeration()
        Do While pe.hasMoreElements()
          te = pe.nextElement().createEnumeration()
          Do While te.hasMoreElements()
            t = te.nextElement()
            If t.TextPortionType = "TextField" Then
              If t.TextField.supportsService("com.sun.star.text.textfield.FileName") Then
                If Not t.TextField.IsFixed Then t.String = NameFor(t.TextField, shown)
              End If
            End If
          Loop
        Loop
      End If
    Next j
  Next i
End Sub

Sub Done(note As String, userUrl As String, sfa As Object)
  On Error Resume Next
  Dim t As Object
  t = createUnoService("com.sun.star.io.TextOutputStream")
  t.setOutputStream(sfa.openFileWrite(userUrl & "/punchlist-done.txt"))
  t.setEncoding("UTF-8")
  t.writeString(note)
  t.closeOutput()
  StarDesktop.terminate()
End Sub

Function CommentIndex(doc As Object) As String
  Dim fields As Object, field As Object, count As Long, text As String
  fields = doc.TextFields.createEnumeration()
  Do While fields.hasMoreElements()
    field = fields.nextElement()
    If field.supportsService("com.sun.star.text.TextField.Annotation") Then
      count = count + 1
      text = text & Chr(10) & field.Content
    End If
  Loop
  CommentIndex = count & text
End Function

Sub ListChanges(doc As Object, sfa As Object, url As String)
  Dim t As Object, styles As Object, st As Object, i As Long
  If sfa.exists(url) Then sfa.kill(url)
  t = createUnoService("com.sun.star.io.TextOutputStream")
  t.setOutputStream(sfa.openFileWrite(url))
  t.setEncoding("UTF-8")
  gType = ""
  t.writeString("N" & Chr(9) & doc.Redlines.Count & Chr(10))
  WalkText doc.Text, t
  For i = 0 To doc.Footnotes.Count - 1
    WalkText doc.Footnotes.getByIndex(i), t
  Next i
  For i = 0 To doc.Endnotes.Count - 1
    WalkText doc.Endnotes.getByIndex(i), t
  Next i
  styles = doc.StyleFamilies.getByName("PageStyles")
  For i = 0 To styles.Count - 1
    st = styles.getByIndex(i)
    If st.HeaderIsOn Then WalkText st.HeaderText, t
    If st.FooterIsOn Then WalkText st.FooterText, t
  Next i
  t.closeOutput()
End Sub

Function EscapeComment(s As String) As String
  Dim r As String
  r = Join(Split(s, Chr(92)), Chr(92) & Chr(92))
  r = Join(Split(r, Chr(13) & Chr(10)), Chr(10))
  r = Join(Split(r, Chr(13)), Chr(10))
  r = Join(Split(r, Chr(10)), Chr(92) & "n")
  EscapeComment = Join(Split(r, Chr(9)), Chr(92) & "t")
End Function

Function Flat(s As String) As String
  Dim r As String
  r = Join(Split(s, Chr(9)), " ")
  r = Join(Split(r, Chr(13)), " ")
  Flat = Join(Split(r, Chr(10)), " ")
End Function

Function Stamp(d As Object) As String
  Stamp = Format(d.Year, "0000") & "-" & Format(d.Month, "00") & "-" & Format(d.Day, "00") & "T" & _
    Format(d.Hours, "00") & ":" & Format(d.Minutes, "00") & ":" & Format(d.Seconds, "00")
End Function

Sub WalkText(x As Object, t As Object)
  Dim e As Object, p As Object, names As Variant, i As Long
  e = x.createEnumeration()
  Do While e.hasMoreElements()
    p = e.nextElement()
    If p.supportsService("com.sun.star.text.TextTable") Then
      names = p.getCellNames()
      For i = LBound(names) To UBound(names)
        WalkText p.getCellByName(names(i)), t
      Next i
    ElseIf p.supportsService("com.sun.star.text.Paragraph") Then
      WalkPara p, t
    End If
  Loop
End Sub

Sub WalkPara(p As Object, t As Object)
  Dim e As Object, r As Object, kind As String, was As String, now As String, s As String, _
    touched As Boolean, f As Object
  touched = (gType <> "")
  e = p.createEnumeration()
  Do While e.hasMoreElements()
    r = e.nextElement()
    kind = r.TextPortionType
    If kind = "Redline" Then
      touched = True
      If r.IsStart Then
        gType = r.RedlineType
        gBy = r.RedlineAuthor
        gAt = Stamp(r.RedlineDateTime)
        gText = ""
      Else
        t.writeString("C" & Chr(9) & gType & Chr(9) & Flat(gBy) & Chr(9) & gAt & Chr(9) & Flat(gText) & Chr(10))
        gType = ""
      End If
    ElseIf kind = "Text" Or kind = "TextField" Then
      s = r.getString()
      If gType = "Delete" Then
        was = was & s
        gText = gText & s
      ElseIf gType = "Insert" Then
        now = now & s
        gText = gText & s
      Else
        was = was & s
        now = now & s
        If gType <> "" Then gText = gText & s
      End If
    ElseIf kind = "Annotation" Then
      f = r.TextField
      touched = True
      t.writeString("C" & Chr(9) & "Comment" & Chr(9) & Flat(f.Author) & Chr(9) & _
        Stamp(f.DateTimeValue) & Chr(9) & EscapeComment(f.Content) & Chr(10))
    End If
  Loop
  If touched Then t.writeString("P" & Chr(9) & Flat(was) & Chr(9) & Flat(now) & Chr(10))
End Sub
' Writes values into a spreadsheet and saves it in its own format, so everything else in it (sheets, styles, colors,
' widths, merged cells, rules) stays as it was. The job file: the file's URL, the sheet's name, then one line per step:
'   R <after> <count>   insert <count> rows below sheet row index <after>, each formatted like that row
'   S <row> <col> <text> / N <row> <col> <number>   set a cell (indexes from 0); text has \\, \n and \t escaped
Sub Edit
  On Error GoTo Failed
  Dim ps As Object, sfa As Object, tin As Object, doc As Object, sh As Object, userUrl As String, _
    src As String, line As String, f As Variant, i As Long
  ps = createUnoService("com.sun.star.util.PathSubstitution")
  userUrl = ps.getSubstituteVariableValue("$(user)")
  sfa = createUnoService("com.sun.star.ucb.SimpleFileAccess")
  tin = createUnoService("com.sun.star.io.TextInputStream")
  tin.setInputStream(sfa.openFileRead(userUrl & "/punchlist-edit.txt"))
  tin.setEncoding("UTF-8")
  src = tin.readLine()
  Dim a(0) As New com.sun.star.beans.PropertyValue
  a(0).Name = "Hidden"
  a(0).Value = True
  doc = StarDesktop.loadComponentFromURL(src, "_blank", 0, a())
  sh = doc.Sheets.getByName(Unescape(tin.readLine()))
  Do While Not tin.isEOF()
    line = tin.readLine()
    Do While Len(line) > 0 And (Right(line, 1) = Chr(10) Or Right(line, 1) = Chr(13))
      line = Left(line, Len(line) - 1)
    Loop
    f = Split(line, Chr(9))
    If IsFormulaEdit(sh, f) Then
      tin.closeInput()
      doc.setModified(False)
      doc.close(True)
      Done "failed: cell holds a formula", userUrl, sfa
      Exit Sub
    End If
    If f(0) = "R" Then
      sh.Rows.insertByIndex(CLng(f(1)) + 1, CLng(f(2)))
      For i = 1 To CLng(f(2))
        sh.copyRange(sh.getCellByPosition(0, CLng(f(1)) + i).CellAddress, _
          sh.getCellRangeByPosition(0, CLng(f(1)), sh.Columns.Count - 1, CLng(f(1))).RangeAddress)
        sh.getCellRangeByPosition(0, CLng(f(1)) + i, sh.Columns.Count - 1, CLng(f(1)) + i).clearContents( _
          com.sun.star.sheet.CellFlags.VALUE + com.sun.star.sheet.CellFlags.DATETIME + _
          com.sun.star.sheet.CellFlags.STRING + com.sun.star.sheet.CellFlags.FORMULA + _
          com.sun.star.sheet.CellFlags.ANNOTATION)
      Next i
    ElseIf f(0) = "S" Then
      sh.getCellByPosition(CLng(f(2)), CLng(f(1))).setString(Unescape(f(3)))
    ElseIf f(0) = "N" Then
      sh.getCellByPosition(CLng(f(2)), CLng(f(1))).setValue(Val(f(3)))
    End If
  Loop
  tin.closeInput()
  doc.store()
  doc.close(True)
  Done "ok", userUrl, sfa
  Exit Sub
Failed:
  Done "failed: " & Error$, userUrl, sfa
End Sub

' A formula belongs to the team, regardless of the workbook format.
Function IsFormulaEdit(sh As Object, f As Variant) As Boolean
  IsFormulaEdit = False
  If f(0) <> "S" And f(0) <> "N" Then Exit Function
  IsFormulaEdit = sh.getCellByPosition(CLng(f(2)), CLng(f(1))).Type = com.sun.star.table.CellContentType.FORMULA
End Function

Function Unescape(s As String) As String
  Dim r As String, i As Long, c As String
  i = 1
  Do While i <= Len(s)
    c = Mid(s, i, 1)
    If c = "\" And i < Len(s) Then
      i = i + 1
      c = Mid(s, i, 1)
      If c = "n" Then
        r = r & Chr(10)
      ElseIf c = "r" Then
        r = r & Chr(13)
      ElseIf c = "t" Then
        r = r & Chr(9)
      Else
        r = r & c
      End If
    Else
      r = r & c
    End If
    i = i + 1
  Loop
  Unescape = r
End Function
`;
const MACRO_BODY = escapeXmlTextAndQuotes(BASIC);
const MACRO_OPEN = '<script:module xmlns:script="http://openoffice.org/2000/script"'
  + ' script:name="Punchlist" script:language="StarBasic">';
export const MACRO = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE script:module PUBLIC "-//OpenOffice.org//DTD OfficeDocument 1.0//EN" "module.dtd">
${MACRO_OPEN}${MACRO_BODY}</script:module>
`;

/**
 * One tracked change or comment: what kind, who made it, when (as the file records it, with no time zone), and the
 * words concerned.
 */
interface TrackedChange { kind: 'insert' | 'delete' | 'format' | 'comment'; by: string; at: string; text: string }
/** A paragraph (or table cell) with changes in it: as it was, as it reads with them accepted, the changes in order. */
interface ChangedPassage { before: string; after: string; changes: TrackedChange[] }
/**
 * `tracked` is how many tracked changes the file has. `complete` is false when some of them are in a part of the file
 * the list does not reach.
 */
export interface ChangeList { passages: ChangedPassage[]; tracked: number; complete: boolean }

function changeKind(kind: string): TrackedChange['kind'] {
  if (kind === 'Insert') return 'insert';
  if (kind === 'Delete') return 'delete';
  if (kind === 'Comment') return 'comment';
  return 'format';
}

/** The macro escapes comment text to keep it in a single field (#1780). */
function unescapeComment(text: string): string {
  const decoded: Record<string, string> = { n: '\n', t: '\t', '\\': '\\' };
  return text.replace(/\\([nt\\])/g, (_escape, char: string) => decoded[char]);
}

/** What reading the macro's list has gathered so far. */
interface ListState {
  passages: ChangedPassage[];
  tracked: number;
  /** how many tracked changes (not comments) the list names */
  listed: number;
  pending: TrackedChange[];
  /** a paragraph whose change is still open: it ends in the next paragraph */
  open: { before: string; after: string } | null;
}

/** a "C" line: one change or comment, kept until its paragraph's "P" line */
function addChange(state: ListState, fields: string[]): void {
  const kind = changeKind(fields[1]);
  if (kind !== 'comment') state.listed++;
  const text = fields[4] ?? '';
  state.pending.push({
    kind, by: fields[2] ?? '', at: fields[3] ?? '', text: kind === 'comment' ? unescapeComment(text) : text,
  });
}

/** a "P" line: the paragraph as it was and as it is; a change that runs into the next paragraph joins the two */
function addParagraph(state: ListState, fields: string[]): void {
  let before = fields[1] ?? '';
  let after = fields[2] ?? '';
  if (state.open) {
    const first = state.pending[0]?.kind;
    before = state.open.before + (first === 'insert' ? '' : '\n') + before;
    after = state.open.after + (first === 'delete' ? '' : '\n') + after;
    state.open = null;
  }
  if (!state.pending.length) {
    state.open = { before, after }; // its change is still open: it ends in the next paragraph
    return;
  }
  state.passages.push({ before, after, changes: state.pending });
  state.pending = [];
}

/**
 * Reads the list the macro wrote. A change that runs from one paragraph into the next (a paragraph break deleted or
 * added) joins the two into one passage.
 */
export function readChangeList(text: string): ChangeList {
  const state: ListState = { passages: [], tracked: 0, listed: 0, pending: [], open: null };
  for (const line of text.split('\n')) {
    const fields = line.split('\t');
    if (fields[0] === 'N') state.tracked = Number(fields[1]) || 0;
    else if (fields[0] === 'C') addChange(state, fields);
    else if (fields[0] === 'P') addParagraph(state, fields);
  }
  return { passages: state.passages, tracked: state.tracked, complete: state.listed === state.tracked };
}

const escaped = (v: string) => v
  .replace(/\\/g, '\\\\')
  .replace(/\r/g, '\\r')
  .replace(/\n/g, '\\n')
  .replace(/\t/g, '\\t');
/** the edit job the macro reads: the file, the sheet, then a line per step */
export function editJob(url: string, sheet: string, steps: SheetEdit[]): string {
  const line = (step: SheetEdit) => {
    if (step.kind === 'rows') return `R\t${step.after}\t${step.count}`;
    if (typeof step.value === 'number') return `N\t${step.row}\t${step.col}\t${step.value}`;
    return `S\t${step.row}\t${step.col}\t${escaped(step.value)}`;
  };
  return [url, escaped(sheet), ...steps.map(line), ''].join('\n');
}
