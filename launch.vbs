Option Explicit
Dim shell, fso, appDir, nodePath, serverJs, chromePath, edgePath, browserPath, profileDir, url, ok, i
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

appDir = fso.GetParentFolderName(WScript.ScriptFullName)
serverJs = appDir & "\server.js"
profileDir = appDir & "\browser-profile"
url = "http://127.0.0.1:47291"

Function IsServerUp()
  On Error Resume Next
  Dim http
  Set http = CreateObject("MSXML2.XMLHTTP")
  http.Open "GET", url & "/api/health", False
  http.Send
  If Err.Number = 0 And http.Status = 200 Then
    IsServerUp = True
  Else
    IsServerUp = False
  End If
  On Error GoTo 0
End Function

If Not IsServerUp() Then
  shell.CurrentDirectory = appDir
  shell.Run "node.exe """ & serverJs & """", 0, False
  For i = 1 To 25
    WScript.Sleep 180
    If IsServerUp() Then Exit For
  Next
End If

chromePath = shell.ExpandEnvironmentStrings("%LOCALAPPDATA%\Google\Chrome\Application\chrome.exe")
If Not fso.FileExists(chromePath) Then
  chromePath = shell.ExpandEnvironmentStrings("%ProgramFiles%\Google\Chrome\Application\chrome.exe")
End If
edgePath = shell.ExpandEnvironmentStrings("%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe")
If Not fso.FileExists(edgePath) Then
  edgePath = shell.ExpandEnvironmentStrings("%ProgramFiles%\Microsoft\Edge\Application\msedge.exe")
End If

If fso.FileExists(chromePath) Then
  browserPath = chromePath
ElseIf fso.FileExists(edgePath) Then
  browserPath = edgePath
Else
  shell.Run url, 1, False
  WScript.Quit
End If

shell.Run """" & browserPath & """ --app=" & url & " --user-data-dir=""" & profileDir & """ --window-size=1420,900", 1, False
