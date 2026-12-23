{-# LANGUAGE OverloadedStrings #-}
module Pi.Codemode
  ( callTool, tryTool, ToolCall(..), concurrentlyTools
  , listTools, describeTool, emit, emitJson
  -- * Reading tool results: they are aeson Values. Use these instead of
  -- guessing: there is no aeson-lens, and KeyMap is its own type, not HashMap.
  , getField, objectKeys
  , (.:), (.:?)
  , Result(..), parseJSON, withObject
  ) where

import Data.Aeson (ToJSON, Value(..), object, (.=), encode, eitherDecodeStrict', (.:), (.:?), Result(..), parseJSON, withObject)
import Data.Aeson.Key (fromText, toText)
import qualified Data.Aeson.KeyMap as KM
import qualified Data.ByteString.Char8 as BS
import qualified Data.ByteString.Lazy.Char8 as LBS
import Data.Text (Text)
import qualified Data.Text as T
import System.IO (hFlush, stdin, stdout)

send :: Value -> IO ()
send value = LBS.putStrLn (encode value) >> hFlush stdout

request :: Value -> IO (Either Text Value)
request value = do
  send value
  raw <- BS.hGetLine stdin
  case eitherDecodeStrict' raw of
    Right reply -> decodeReply reply
    Left _ -> invalidReply

invalidReply :: IO a
invalidReply = ioError (userError "Invalid response from Pi")

decodeReply :: Value -> IO (Either Text Value)
decodeReply (Object obj)
  | Just result <- KM.lookup "value" obj = pure (Right result)
  | Just (String err) <- KM.lookup "error" obj = pure (Left err)
decodeReply _ = invalidReply

unwrap :: Either Text a -> IO a
unwrap = either (ioError . userError . T.unpack) pure

-- | Look up a field of a top-level JSON object: @getField v "name" :: Maybe Value@.
getField :: Value -> Text -> Maybe Value
getField (Object obj) key = KM.lookup (fromText key) obj
getField _ _ = Nothing

-- | The keys of a top-level JSON object, in document order; @[]@ for other values.
objectKeys :: Value -> [Text]
objectKeys (Object obj) = map toText (KM.keys obj)
objectKeys _ = []

tryTool :: Text -> Value -> IO (Either Text Value)
tryTool name args = request (object ["op" .= String "call", "name" .= name, "args" .= args])

callTool :: Text -> Value -> IO Value
callTool name args = tryTool name args >>= unwrap

-- | A tool name and its JSON arguments. Constructing this does not make a call.
data ToolCall = ToolCall Text Value

-- | Run independent calls with bounded concurrency. Results are in input order;
-- individual tool failures are returned as Left. The whole batch is awaited.
concurrentlyTools :: [ToolCall] -> IO [Either Text Value]
concurrentlyTools [] = pure []
concurrentlyTools calls = do
  result <- request (object ["op" .= String "batch", "calls" .= map encodeCall calls]) >>= unwrap
  case result of
    Array replies | length replies == length calls -> traverse decodeReply (foldr (:) [] replies)
    _ -> invalidReply
  where
    encodeCall (ToolCall name args) = object ["name" .= name, "args" .= args]

listTools :: IO Value
listTools = request (object ["op" .= String "list"]) >>= unwrap

describeTool :: Text -> IO Value
describeTool name = request (object ["op" .= String "describe", "name" .= name]) >>= unwrap

emit :: ToJSON a => a -> IO ()
emit = emitJson

emitJson :: ToJSON a => a -> IO ()
emitJson value = send (object ["op" .= String "emit", "value" .= value])
