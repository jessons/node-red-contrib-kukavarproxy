module.exports = function(RED) {
    "use strict";
    
    const net = require('net');
    
    function KukaVarProxyNode(config) {
        RED.nodes.createNode(this, config);
        const node = this;
        
        // Initialize configuration parameters
        node.name = config.name || '';
        node.ip = config.ip;
        node.port = config.port;
        node.varname = config.varname;
        node.operation = config.operation || 'read';
        node.value = config.value;
        node.debug = config.debug || false;
        node.usemsgvar = config.usemsgvar || false;
        node.isProcessing = false;
        node.queue = [];
        node.currentClient = null;
        node.msgId = 0;
        
        // Enhanced debug logging method with timestamp
        node.debugLog = function(message) {
            const timestamp = new Date().toISOString().split('T')[1].split('.')[0];
            if (node.debug) {
                node.log(`[DEBUG] [${timestamp}] ${message}`);
            }
        };
        
        // Generate next message ID
        node.getNextMsgId = function() {
            const id = node.msgId;
            node.msgId = (node.msgId + 1) % 65536;
            return id;
        };
        
        // Build read request message
        node.buildReadRequest = function(varname, msgId) {
            const varnameBuffer = Buffer.from(varname, 'ascii');
            const varnameLength = varnameBuffer.length;
            const contentLength = 1 + 2 + varnameLength;
            const buffer = Buffer.alloc(2 + 2 + contentLength);
            let offset = 0;
            
            buffer.writeUInt16BE(msgId, offset);
            offset += 2;
            buffer.writeUInt16BE(contentLength, offset);
            offset += 2;
            buffer.writeUInt8(0, offset);
            offset += 1;
            buffer.writeUInt16BE(varnameLength, offset);
            offset += 2;
            varnameBuffer.copy(buffer, offset);
            
            node.debugLog(`Building read request - ID: ${msgId}, Variable: ${varname}, Data: ${buffer.toString('hex')}`);
            return buffer;
        };
        
        // Build write request message
        node.buildWriteRequest = function(varname, value, msgId) {
            const cleanVarname = varname.trim();
            const varnameBuffer = Buffer.from(cleanVarname, 'ascii');
            const valueBuffer = Buffer.from(value.toString(), 'ascii');
            const varnameLength = varnameBuffer.length;
            const valueLength = valueBuffer.length;
            const contentLength = 1 + 2 + varnameLength + 2 + valueLength;
            const buffer = Buffer.alloc(2 + 2 + contentLength);
            let offset = 0;
            
            buffer.writeUInt16BE(msgId, offset);
            offset += 2;
            buffer.writeUInt16BE(contentLength, offset);
            offset += 2;
            buffer.writeUInt8(1, offset);
            offset += 1;
            buffer.writeUInt16BE(varnameLength, offset);
            offset += 2;
            varnameBuffer.copy(buffer, offset);
            offset += varnameLength;
            buffer.writeUInt16BE(valueLength, offset);
            offset += 2;
            valueBuffer.copy(buffer, offset);
            
            node.debugLog(`Building write request - ID: ${msgId}, Original variable: "${varname}", Cleaned: "${cleanVarname}", Value: ${value}, Data: ${buffer.toString('hex')}`);
            return buffer;
        };
        
        // Parse response message
        node.parseResponse = function(data, msgId, varname) {
            node.debugLog(`Received response - Variable: ${varname}, Expected ID: ${msgId}, Raw data length: ${data.length} bytes, Raw data: ${data.toString('hex')}`);
            
            if (data.length < 10) {
                return { error: `Response data too short (${data.length} bytes)` };
            }
            
            let offset = 0;
            const responseMsgId = data.readUInt16BE(offset);
            offset += 2;
            const contentLength = data.readUInt16BE(offset);
            offset += 2;
            
            node.debugLog(`Parsing response - Variable: ${varname}, Expected ID: ${msgId}, Actual ID: ${responseMsgId}, Content length: ${contentLength}`);
            
            if (data.length !== 2 + 2 + contentLength) {
                return { error: `Response length mismatch, expected ${2 + 2 + contentLength} bytes, got ${data.length} bytes` };
            }
            
            const mode = data.readUInt8(offset);
            offset += 1;
            const valueLength = data.readUInt16BE(offset);
            offset += 2;
            
            let value = '';
            if (valueLength > 0 && offset + valueLength <= data.length - 3) {
                value = data.toString('ascii', offset, offset + valueLength);
                offset += valueLength;
            }
            
            const tail = data.slice(offset, offset + 3).toString('hex');
            const isSuccess = tail === '000101';
            const isError = tail === '000000';
            
            node.debugLog(`Parsing response tail - Variable: ${varname}, Mode: ${mode}, Value length: ${valueLength}, Value: "${value}", Tail identifier: ${tail}, Success: ${isSuccess}, Error: ${isError}`);
            
            return {
                msgId: responseMsgId,
                mode,
                value,
                valueLength,
                tail,
                isSuccess,
                isError,
                error: (!isSuccess && !isError) ? `Unknown tail identifier: ${tail} (please check device protocol)` : null
            };
        };
        
        // Establish connection
        node.establishConnection = function(ip, port, callback) {
            if (node.currentClient && !node.currentClient.destroyed) {
                node.debugLog(`Reusing existing connection to ${ip}:${port}`);
                return callback(null, node.currentClient);
            }
            
            const client = new net.Socket();
            node.currentClient = client;
            let isConnected = false;
            
            node.debugLog(`Starting connection to ${ip}:${port}`);
            
            const connectTimeout = setTimeout(() => {
                if (!isConnected) {
                    client.destroy();
                    callback(new Error(`Connection timeout (1s) to ${ip}:${port}`));
                }
            }, 1000);
            
            client.connect(port, ip, () => {
                clearTimeout(connectTimeout);
                isConnected = true;
                node.debugLog(`Successfully connected to ${ip}:${port}`);
                callback(null, client);
            });
            
            client.on('error', (err) => {
                clearTimeout(connectTimeout);
                node.debugLog(`Connection error to ${ip}:${port}: ${err.message}`);
                if (!isConnected) {
                    callback(err);
                }
            });
            
            client.on('close', (hadError) => {
                node.debugLog(`Connection closed to ${ip}:${port}, had error: ${hadError}`);
                if (node.currentClient === client) {
                    node.currentClient = null;
                }
            });
        };
        
        // Read single variable
        node.readVariable = function(client, varname, msg, currentIndex, debug, callback) {
            const msgId = node.getNextMsgId();
            const statusText = `Reading: ${varname} (${currentIndex + 1}/${msg._totalVars})`;
            node.status({ fill: 'blue', shape: 'dot', text: statusText });
            node.debugLog(`Starting to read variable[${currentIndex + 1}/${msg._totalVars}]: ${varname}, ID: ${msgId}`);
            
            let isCallbackCalled = false;
            const requestBuffer = node.buildReadRequest(varname, msgId);
            
            const timeout = setTimeout(() => {
                if (!isCallbackCalled) {
                    isCallbackCalled = true;
                    node.error(`Read timeout[${currentIndex + 1}/${msg._totalVars}]: ${varname} (1s)`);
                    msg._processedVars++;
                    node.debugLog(`Read timeout update counter: ${msg._processedVars}/${msg._totalVars}`);
                    
                    if (!msg.payload) msg.payload = {};
                    msg.payload[varname] = { error: 'Read timeout (1s)' };
                    
                    callback(new Error('Read timeout (1s)'));
                }
            }, 1000);
            
            const onData = (data) => {
                const response = node.parseResponse(data, msgId, varname);
                
                if (response.msgId !== msgId) {
                    node.debugLog(`Ignoring mismatched response ID: expected ${msgId}, got ${response.msgId}, Variable: ${varname}`);
                    return;
                }
                
                clearTimeout(timeout);
                if (!isCallbackCalled) {
                    isCallbackCalled = true;
                    client.removeListener('data', onData);
                    
                    msg._processedVars++;
                    node.debugLog(`Read variable update counter: ${msg._processedVars}/${msg._totalVars}, Variable: ${varname}`);
                    
                    if (!msg.payload) msg.payload = {};
                    
                    if (response.error) {
                        msg.payload[varname] = { error: response.error };
                        callback(new Error(response.error));
                        return;
                    }
                    
                    if (response.isSuccess) {
                        msg.payload[varname] = { value: response.value };
                        callback(null);
                    } else {
                        msg.payload[varname] = { error: `Read failed` };
                        callback(new Error(`Read failed`));
                    }
                }
            };
            
            client.on('data', onData);
            client.write(requestBuffer, (err) => {
                if (err) {
                    node.debugLog(`Failed to send read request: ${err.message}, Variable: ${varname}`);
                    clearTimeout(timeout);
                    if (!isCallbackCalled) {
                        isCallbackCalled = true;
                        msg._processedVars++;
                        callback(err);
                    }
                } else {
                    node.debugLog(`Read request sent, Variable: ${varname}, ID: ${msgId}`);
                }
            });
        };
        
        // Write single variable
        node.writeVariable = function(client, varname, value, msg, currentIndex, debug, callback) {
            const msgId = node.getNextMsgId();
            const statusText = `Writing: ${varname} (${currentIndex + 1}/${msg._totalVars})`;
            node.status({ fill: 'blue', shape: 'dot', text: statusText });
            node.debugLog(`Starting to write variable[${currentIndex + 1}/${msg._totalVars}]: ${varname}=${value}, ID: ${msgId}`);
            
            let isCallbackCalled = false;
            const requestBuffer = node.buildWriteRequest(varname, value, msgId);
            
            const timeout = setTimeout(() => {
                if (!isCallbackCalled) {
                    isCallbackCalled = true;
                    node.error(`Write timeout[${currentIndex + 1}/${msg._totalVars}]: ${varname} (1s)`);
                    msg._processedVars++;
                    node.debugLog(`Write timeout update counter: ${msg._processedVars}/${msg._totalVars}`);
                    
                    if (!msg.payload) msg.payload = {};
                    msg.payload[varname] = { error: 'Write timeout (1s)' };
                    
                    callback(new Error('Write timeout (1s)'));
                }
            }, 1000);
            
            const onData = (data) => {
                const response = node.parseResponse(data, msgId, varname);
                
                if (response.msgId !== msgId) {
                    node.debugLog(`Ignoring mismatched response ID: expected ${msgId}, got ${response.msgId}, Variable: ${varname}`);
                    return;
                }
                
                clearTimeout(timeout);
                if (!isCallbackCalled) {
                    isCallbackCalled = true;
                    client.removeListener('data', onData);
                    
                    msg._processedVars++;
                    node.debugLog(`Write variable update counter: ${msg._processedVars}/${msg._totalVars}, Variable: ${varname}`);
                    
                    if (!msg.payload) msg.payload = {};
                    
                    if (response.error) {
                        msg.payload[varname] = { 
                            error: response.error, 
                            mode: response.mode,
                            valueReceived: response.value
                        };
                        callback(new Error(response.error));
                        return;
                    }
                    
                    if (response.isSuccess) {
                        msg.payload[varname] = { 
                            status: 'success',
                            value: response.value
                        };
                        callback(null);
                    } else {
                        msg.payload[varname] = { 
                            error: `Write failed`
                        };
                        callback(new Error(`Write failed`));
                    }
                }
            };
            
            client.on('data', onData);
            client.write(requestBuffer, (err) => {
                if (err) {
                    node.debugLog(`Failed to send write request: ${err.message}, Variable: ${varname}`);
                    clearTimeout(timeout);
                    if (!isCallbackCalled) {
                        isCallbackCalled = true;
                        msg._processedVars++;
                        callback(err);
                    }
                } else {
                    node.debugLog(`Write request sent, Variable: ${varname}, Value: ${value}, ID: ${msgId}`);
                }
            });
        };
        
        // Multi-variable processing
        node.processVariables = function(ip, port, variables, msg, operation, debug) {
            if (variables.length === 0) {
                node.error('No variables to process');
                node.status({ fill: 'red', shape: 'ring', text: 'No variables' });
                node.isProcessing = false;
                node.processQueue();
                return;
            }

            msg._totalVars = variables.length;
            msg._processedVars = 0;
            msg.payload = {};
            msg._sent = false;
            node.debugLog(`Starting multi-variable processing, Total: ${msg._totalVars}, Operation: ${operation}, Target IP: ${ip}:${port}`);
            
            node.establishConnection(ip, port, (err, client) => {
                if (err) {
                    node.error(`Connection failed: ${err.message}`);
                    node.status({ fill: 'red', shape: 'ring', text: 'Connection failed' });
                    node.isProcessing = false;
                    node.processQueue();
                    return;
                }
                
                const processNext = (index) => {
                    if (index >= variables.length) {
                        client.destroy();
                        node.currentClient = null;
                        node.debugLog(`All variables processed, closing connection to ${ip}:${port}`);
                        
                        const finalCount = Math.min(msg._processedVars, msg._totalVars);
                        if (msg._processedVars !== msg._totalVars) {
                            node.error(`Counter final correction: ${msg._processedVars} → ${finalCount}/${msg._totalVars}`);
                            msg._processedVars = finalCount;
                        }
                        
                        if (!msg._sent) {
                            msg._sent = true;
                            msg.status = msg.status || (finalCount === msg._totalVars ? 'success' : 'partial_error');
                            node.send(msg);
                            node.debugLog(`Sending final result message, Status: ${msg.status}, Completed: ${finalCount}/${msg._totalVars}`);
                        }
                        
                        node.status({ 
                            fill: msg.status === 'partial_error' ? 'yellow' : 'green', 
                            shape: 'dot', 
                            text: `${msg.status === 'partial_error' ? 'Partial success' : 'Completed'}(${finalCount}/${msg._totalVars})` 
                        });
                        node.isProcessing = false;
                        node.processQueue();
                        return;
                    }

                    const varData = variables[index];
                    const varname = operation === 'read' ? varData : varData.name;
                    const value = varData.value;
                    
                    node.debugLog(`Preparing to process variable[${index + 1}/${msg._totalVars}]: ${varname}${operation === 'write' ? '=' + value : ''}`);
                    
                    const handler = operation === 'read' ? node.readVariable : node.writeVariable;
                    const args = operation === 'read' 
                        ? [client, varname, msg, index, debug, processCallback]
                        : [client, varname, value, msg, index, debug, processCallback];
                    
                    handler.apply(node, args);
                    
                    function processCallback(err) {
                        if (err) {
                            node.debugLog(`Variable[${index + 1}/${msg._totalVars}] ${varname} processing error: ${err.message}`);
                            msg.status = 'partial_error';
                        } else {
                            node.debugLog(`Variable[${index + 1}/${msg._totalVars}] ${varname} processed successfully`);
                        }
                        
                        if (msg._processedVars !== index + 1) {
                            node.error(`Counter verification failed: expected ${index + 1}, got ${msg._processedVars}, Variable: ${varname}`);
                            if (msg._processedVars < index + 1) {
                                msg._processedVars = index + 1;
                                node.debugLog(`Counter corrected: ${msg._processedVars}/${msg._totalVars}`);
                            }
                        }
                        
                        processNext(index + 1);
                    }
                };

                processNext(0);
            });
        };
        
        // Process queue
        node.processQueue = function() {
            if (node.queue.length > 0 && !node.isProcessing) {
                const task = node.queue.shift();
                node.isProcessing = true;
                node.debugLog(`Taking task from queue, remaining tasks: ${node.queue.length}`);
                node.processVariables(task.ip, task.port, task.variables, task.msg, task.operation, task.debug);
            }
        };
        
        // Handle input messages (core modification: enhanced array check logging)
        node.on('input', (msg) => {
            const debug = msg.debug !== undefined ? msg.debug : node.debug;
            const ip = msg.ip || node.ip;
            const port = msg.port || node.port;
            const operation = msg.operation || node.operation;
            let variables = [];
            
            if (node.usemsgvar) {
                if (operation === 'read') {
                    // Core modification: output detailed info of msg.varname for type diagnosis
                    node.debugLog(`===== Read operation variable verification =====`);
                    node.debugLog(`msg.varname raw value: ${JSON.stringify(msg.varname)}`);
                    node.debugLog(`msg.varname type: ${typeof msg.varname}`);
                    node.debugLog(`Is array: ${Array.isArray(msg.varname)}`);
                    node.debugLog(`Constructor: ${msg.varname?.constructor?.name || 'undefined'}`);
                    node.debugLog(`===============================================`);
                    
                    if (!Array.isArray(msg.varname)) {
                        // More detailed error message including actual type
                        node.error(`For read operation with message variables, msg.varname must be an array. Actual type: ${typeof msg.varname}, Constructor: ${msg.varname?.constructor?.name || 'undefined'}`);
                        node.status({ fill: 'red', shape: 'ring', text: 'Variable format error' });
                        return;
                    }
                    variables = msg.varname;
                } else if (operation === 'write') {
                    if (typeof msg.varname !== 'object' || Array.isArray(msg.varname) || msg.varname === null) {
                        node.error('For write operation with message variables, msg.varname must be a JSON object');
                        node.status({ fill: 'red', shape: 'ring', text: 'Variable format error' });
                        return;
                    }
                    variables = Object.entries(msg.varname).map(([key, val]) => ({name: key, value: val}));
                }
            } else {
                if (operation === 'read') {
                    variables = [node.varname];
                } else {
                    variables = [{name: node.varname, value: msg.value || node.value}];
                }
            }
            
            variables.forEach((varData, index) => {
                const varname = operation === 'read' ? varData : varData.name;
                if (typeof varname === 'string' && (varname.trim() !== varname)) {
                    node.debugLog(`Variable name[${index + 1}] contains spaces: "${varname}", will be automatically cleaned`);
                }
            });
            
            node.debugLog(`Received input message: operation=${operation}, total variables=${variables.length}, target IP: ${ip}:${port}, message ID: ${msg._msgid}`);

            if (!ip || !port || variables.length === 0) {
                node.error('Missing required parameters: IP address, port and variable name are required');
                node.status({ fill: 'red', shape: 'ring', text: 'Missing parameters' });
                return;
            }
            
            node.queue.push({
                ip,
                port,
                operation,
                variables,
                msg,
                debug
            });
            
            node.debugLog(`Message added to queue, current queue length: ${node.queue.length}`);
            node.processQueue();
        });
        
        // Cleanup when node closes
        node.on('close', () => {
            if (node.currentClient) {
                node.debugLog('Node closing, destroying current connection');
                node.currentClient.destroy();
            }
            node.queue = [];
            node.isProcessing = false;
            node.status({});
        });
    }
    
    RED.nodes.registerType('kukavarproxy', KukaVarProxyNode);
};