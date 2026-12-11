Set fso = CreateObject("Scripting.FileSystemObject")
scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
Set WshShell = CreateObject("WScript.Shell")
exitCode = WshShell.Run("""" & scriptDir & "\run-consolidate.cmd""", 0, True)
WScript.Quit exitCode