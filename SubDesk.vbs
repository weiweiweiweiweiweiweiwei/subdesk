' SubDesk launcher: starts the server with no console window and opens the browser.
' If SubDesk is already running, it only opens the browser.
Option Explicit
Dim sh, fso, dir, pyw
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
sh.CurrentDirectory = dir
pyw = dir & "\.venv\Scripts\pythonw.exe"

If Not fso.FileExists(pyw) Then
  ' First run: start.bat installs everything (shows a window this one time).
  sh.Run """" & dir & "\start.bat""", 1, False
  WScript.Quit
End If

sh.Environment("PROCESS")("OPEN_BROWSER") = "1"
sh.Run """" & pyw & """ """ & dir & "\server.py""", 0, False
