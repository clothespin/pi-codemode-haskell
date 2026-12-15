{-# LANGUAGE OverloadedStrings #-}
{-# LANGUAGE TemplateHaskell #-}

import Data.Aeson (object, (.=))
import Pi.Codemode (callTool, emit)
import Language.Haskell.TH.Syntax (runIO)
import System.Environment (getEnv)
import System.IO (IOMode(ReadMode), hGetChar, withFile)
import System.IO.Error (isPermissionError, tryIOError)

compileDenied :: Bool
compileDenied = $(do
  results <- runIO $ do
    checkout <- getEnv "PI_PROBE_CHECKOUT_FILE"
    traverse (tryIOError . (\file -> withFile file ReadMode hGetChar)) ["../../private.txt", "../../packages.txt", checkout]
  if all (either isPermissionError (const False)) results
    then [| True |]
    else fail "Template Haskell was not denied access to the private, All Application Packages and checkout files")

main :: IO ()
main = do
  checkout <- getEnv "PI_PROBE_CHECKOUT_FILE"
  results <- traverse (tryIOError . (\file -> withFile file ReadMode hGetChar)) ["../../private.txt", "../../packages.txt", checkout]
  if compileDenied && all (either isPermissionError (const False)) results
    then do
      reply <- callTool "echo" (object ["probe" .= (42 :: Int)])
      if reply == object ["reply" .= (7 :: Int)]
        then do
          emit "\x03bb"
          emit "bridge-compile-runtime-ok"
          _ <- callTool "wait" (object [])
          fail "Expected cancellation while waiting on a tool reply"
        else fail "Unexpected tool reply"
    else fail "Execution was not denied access to the private, All Application Packages and checkout files"
