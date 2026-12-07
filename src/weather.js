'use strict'

import sunTimesManager from "./suntimes.js";
import * as science from "./science.js";

import Feels from 'feels';
import chroma from 'chroma-js';
import * as Highcharts from 'highcharts';
// noinspection ES6UnusedImports
import * as HighchartsAdaptive from 'highcharts/themes/adaptive';
// noinspection ES6UnusedImports
import * as HighchartsBrokenAxis from 'highcharts/modules/broken-axis';
// noinspection ES6UnusedImports
import * as HighchartsStock from 'highcharts/modules/stock';

const weatherIcons = import.meta.glob('../images/weather-icons/*.svg', { eager: true });
const getWeatherIcon = (name) => {
    return weatherIcons[`../images/weather-icons/${name}.svg`]?.default;
}

const milesToKilometers = (miles) => {
    return miles * 1.609344;
}

const metersPerSecondToKilometersPerHour = (mps) => {
    return mps * 3.6;
}

const pressureToQnh = (pressure, elevation) => {
    return Math.floor(pressure * (1 - (0.0065 * elevation) / 288.15) ** -5.25588);
}

const oppositeDirection = (direction) => {
    return direction > 180 ? direction - 180 : direction + 180;
}

// The Font Awesome location-arrow glyph already points to the north-east, so we
// take out those 45 degrees to end up with the same rotation used by the arrows
// in the wind chart (which point where the wind is blowing to).
const arrowIconRotation = (direction) => {
    return oppositeDirection(direction) - 45;
}

const roundTemperature = (temperature) => {
    return parseFloat(temperature.toFixed(1));
}

const roundHumidity = (humidity) => {
    return parseFloat(humidity.toFixed(0));
}

const roundPressure = (pressure) => {
    return parseFloat(pressure.toFixed(0));
}

const roundWindSpeed = (windSpeed) => {
    return parseFloat(windSpeed.toFixed(0));
}

const roundPrecipitation = (precipitation) => {
    return parseFloat(precipitation.toFixed(1));
}

const computePrecipitation = (weather_list) => {
    if (weather_list.length >= 2) {
        const latest = weather_list[0];
        const latest_timestamp = new Date(latest['timestamp']);

        // we want something between 1h and 1h15m ago
        const older_window_start = latest_timestamp - 75 * 60 * 1000;
        const older_window_end = latest_timestamp - 60 * 60 * 1000;

        for (let older of weather_list.slice(1)) {
            if (typeof older['precipitation'] !== 'number') {
                // bad item
                continue;
            }

            const older_timestamp = new Date(older['timestamp']);
            if (older_timestamp >= older_window_start && older_timestamp <= older_window_end) {
                // the window is 15 minutes wide, so the amount of rain fallen in it
                // has to be normalized to get an actual hourly rate
                const elapsed_hours = (latest_timestamp - older_timestamp) / (60 * 60 * 1000);
                return roundPrecipitation(
                    (latest['precipitation'] - older['precipitation']) / elapsed_hours);
            }
        }
    }

    // no usable reference sample - return an undefined value
    return null;
}

/**
 * Computes precipitation deltas for any two samples (because precipitation is a cumulative number).
 * @param totals the original sensor readings, in ascending time order
 */
const precipitationDeltas = (totals) => {
    const deltas = [];
    for (let i = 1; i < totals.length; i++) {
        const delta = roundPrecipitation(totals[i][1] - totals[i - 1][1]);
        deltas.push([totals[i][0], delta > 0 ? delta : 0]);
    }
    return deltas;
}

const isLowVisibility = (metar) => {
    if (metar && metar.hasOwnProperty('visib')) {
        let visibKm = milesToKilometers(parseFloat(metar.visib));
        return visibKm < 5;
    }
    return false;
}

const isStrongWind = (weather) => {
    if (weather && weather['wind_speed']) {
        let windSpeed = roundWindSpeed(metersPerSecondToKilometersPerHour(weather['wind_speed']));
        return windSpeed > 20;
    }
    return false;
}

const isPossibleFog = (weather) => {
    const temperature = weather['temperature'];
    const dewpoint = weather['dew_point'];

    const fogProbability = science.fogProbability(
        {
            t: temperature,
            td: dewpoint,
            windMs: weather['wind_speed'],
            dp3h: 0, // TODO 3-hour pressure tendency,
            isNight: false, // TODO is it night?
            humidSector: false, // TODO what's this??
        }
    );

    console.log(`fog: ${fogProbability}`);
    return fogProbability >= 0.8;
}

const windColorScale = chroma.scale([
    'rgb(0, 255, 0)',
    'rgb(255, 255, 0)',
    'rgb(255, 165, 0)',
    'rgb(255, 0, 0)',
])
    // values are in km/h
    .domain([0, 8, 15, 30]);

const cloudCover = {
    'CAVOK': 0,
    'FEW': 20,
    'SCT': 40,
    'BKN': 75,
    'OVC': 100
};

// to be used if it's not raining
const cloudCoverageIcon = {
    0: {day: 'clear-day', night: 'starry-night'},
    20: {day: 'partly-cloudy-day', night: 'partly-cloudy-night'},
    40: {day: 'overcast-day', night: 'overcast-night'},
    75: {day: 'overcast', night: 'overcast'},
    100: {day: 'extreme', night: 'extreme'},
};

// to be used if it's not raining
const cloudCoverageText = {
    0: 'Sereno',
    20: 'Parzialmente nuvoloso',
    40: 'Parzialmente nuvoloso',
    75: 'Nuvoloso',
    100: 'Coperto',
};

// minimal wind speed (in km/h) for the direction to be significant
const minimalWindSpeed = 4;

const windGradientColor = (value) => {
    return windColorScale(Math.max(0, value)).hex();
}

// Point options driven by the wind speed: the shape and the size tell whether
// the direction is significant, the color encodes the speed itself, while
// marker.direction is the rotation applied to the arrow on chart render.
const windPointOptions = (windSpeed, direction) => {
    const gradient = windGradientColor(windSpeed);
    const significant = windSpeed >= minimalWindSpeed;
    return {
        direction: direction,
        marker: {
            fillColor: gradient,
            lineColor: gradient,
            direction: oppositeDirection(direction),
            symbol: significant ? 'arrowUp' : 'circle',
            radius: significant ? 10 : 4,
        },
    };
}

// Data grouping approximation for the wind series: it keeps the highest speed
// of the group, like the built-in 'high' approximation, but it also rebuilds
// the point options. By default Highcharts computes the aggregated y through
// the approximation and then copies every other option (marker, custom
// properties) from the *first* sample of the group, so the icon and its color
// ended up disagreeing with the plotted value. The approximation function is
// the only place where both are decided at once: writing to
// this.dataGroupInfo.options replaces that default copy.
const windApproximation = function(values) {
    if (!values.length) {
        // empty group, Highcharts drops it
        return undefined;
    }

    const groupedY = Math.max(...values);

    // dataGroupInfo.start is the index of the first sample of the group within
    // the original data array (in both groupAll modes), and dataGroupInfo.length
    // is the amount of samples the group aggregates
    const data = this.options.data;
    const group = this.dataGroupInfo;
    const groupEnd = Math.min(group.start + group.length, data.length);
    let source = data[group.start];
    for (let i = group.start; i < groupEnd; i++) {
        if (data[i] && data[i].y === groupedY) {
            source = data[i];
            break;
        }
    }

    group.options = windPointOptions(groupedY, source ? source.direction : 0);

    return groupedY;
}

const registerArrowMarker = () => {
    Highcharts.SVGRenderer.prototype.symbols.arrowUp = function(x, y, w, h) {
        // scaling from (viewBox 0 0 640 640)
        const scaleX = w / 640;
        const scaleY = h / 640;

        // helper to scale coordinates
        const scale = (coords) => coords.map((val, i) =>
            i % 2 === 0 ? x + val * scaleX : y + val * scaleY
        );

        return [
            'M', ...scale([342.6, 81.4]),
            'C', ...scale([330.1, 68.9, 309.8, 68.9, 297.3, 81.4]),
            'L', ...scale([137.3, 241.4]),
            'C', ...scale([124.8, 253.9, 124.8, 274.2, 137.3, 286.7]),
            'C', ...scale([149.8, 299.2, 170.1, 299.2, 182.6, 286.7]),
            'L', ...scale([288, 181.3]),
            'L', ...scale([288, 552]),
            'C', ...scale([288, 569.7, 302.3, 584, 320, 584]),
            'C', ...scale([337.7, 584, 352, 569.7, 352, 552]),
            'L', ...scale([352, 181.3]),
            'L', ...scale([457.4, 286.7]),
            'C', ...scale([469.9, 299.2, 490.2, 299.2, 502.7, 286.7]),
            'C', ...scale([515.2, 274.2, 515.2, 253.9, 502.7, 241.4]),
            'L', ...scale([342.7, 81.4]),
            'z'
        ];
    };
}

export default {
    weatherUrl: import.meta.env.VITE_WEATHER_API_URL + "/latest?limit=1440",
    metarUrl: import.meta.env.VITE_WEATHER_API_URL + "/metar",
    validityMinutes: parseInt(import.meta.env.VITE_WEATHER_INFO_VALIDITY),
    elevation: import.meta.env.VITE_LOCATION_HEIGHT,

    todayTimestamp: document.querySelector('#today'),
    todayWarning: document.querySelector('#today-warning'),
    // TODO element selectors

    initialize: function () {
        registerArrowMarker();

        Promise.all([
            this.requestWeather(),
            this.requestMetar(),
        ]).then(([weatherData, metarData]) => {
            console.log('Both weather and metar are available');
            // too much data -- console.log(weatherData);
            console.log(metarData);

            const validMetarData = this.isValidMetar(metarData, weatherData) ? metarData : null;

            // update the bare minimum from METAR even if we don't have weather data
            this.updateWithMetarData(validMetarData);
            // update weather conditions (weather situation with a brief text)
            this.updateCondition(weatherData, validMetarData);
        });
    },

    requestWeather: function () {
        return fetch(this.weatherUrl)
            .catch(e => {
                console.error(e);
                // TODO show a proper error message
                this.showDataError();
            })
            .then(response => {
                return response ? response.json() : null;
            })
            .then(data => {
                if (!data) {
                    return null;
                }

                // item are in reversed temporal order, so the first one is the more recent
                let latest = data[0];
                let timestamp = new Date(latest['timestamp']);

                if (!isNaN(this.validityMinutes)) {
                    const takenAt = new Date(timestamp);
                    const ageMinutes = (Date.now() - takenAt.getTime()) / 60000;
                    if (ageMinutes > this.validityMinutes) {
                        this.showDataError();
                    }
                }

                this.todayTimestamp.innerHTML = timestamp.toLocaleDateString([], {
                        weekday: 'long',
                        month: 'long',
                        day: 'numeric',
                    },
                ) + ', ' + timestamp.toLocaleTimeString([], {
                    hour: '2-digit',
                    minute: '2-digit',
                    hour12: false,
                    second: '2-digit',
                    timeZoneName: 'longOffset',
                });
                document.querySelector('#temp-now').innerHTML = roundTemperature(latest['temperature']).toString();
                document.querySelector('#humidity').innerHTML = roundHumidity(latest['humidity']).toString();
                document.querySelector('#dew-point').innerHTML = roundTemperature(latest['dew_point']).toString();
                document.querySelector('#pressure').innerHTML = roundPressure(latest['pressure']).toString();
                document.querySelector('#qnh').innerHTML = pressureToQnh(roundPressure(latest['pressure']),
                    this.elevation).toString();

                let windSpeed = roundWindSpeed(metersPerSecondToKilometersPerHour(latest['wind_speed']));
                document.querySelector('#wind-speed').innerHTML = windSpeed.toString();
                if (windSpeed >= minimalWindSpeed) {
                    document.querySelector('#wind-direction').innerHTML = latest['wind_direction'];

                    const windDirectionArrow = document.querySelector('#wind-direction-arrow');
                    windDirectionArrow.style.color = windGradientColor(windSpeed);
                    windDirectionArrow.style.transform = `rotate(${arrowIconRotation(latest['wind_direction'])}deg)`;
                }
                else {
                    document.querySelector('#wind-direction-container').classList.add('d-none');
                }

                let gustSpeed = roundWindSpeed(metersPerSecondToKilometersPerHour(latest['gust_speed']));
                document.querySelector('#gust-speed').innerHTML = gustSpeed.toString();

                const config = {
                    temp: latest['temperature'],
                    humidity: latest['humidity'],
                    speed: latest['wind_speed'],
                    units: {
                        temp: 'c',
                        speed: 'mps'
                    }
                };
                document.querySelector('#feels-like').innerHTML = roundTemperature(new Feels(config).like()).toString();

                return data;
            })
            .then(data => {
                // this will ensure the empty chart objects are created even if no data is present
                this.createHistoricalCharts(data ?? []);
                return data;
            });
    },

    requestMetar: function () {
        return fetch(this.metarUrl)
            .catch(e => console.error(e))
            .then(response => {
                if (!response || response.status === 204) {
                    return null;
                }
                else {
                    return response.json();
                }
            });
    },

    createHistoricalCharts: function(data) {
        let seriesTemperature = [];
        let seriesDewpoint = [];
        let seriesHumidity = [];
        let seriesPressure = [];
        let seriesWind = [];
        let precipitationTotals = [];
        for (let item of data) {
            try {
                // TODO proper data checks (e.g. key in item)
                seriesTemperature.push([item['timestamp'], roundTemperature(item['temperature'])]);
                seriesDewpoint.push([item['timestamp'], roundTemperature(item['dew_point'])]);
                seriesHumidity.push([item['timestamp'], roundHumidity(item['humidity'])]);
                seriesPressure.push([item['timestamp'], roundPressure(item['pressure'])]);

                let windSpeed = roundWindSpeed(metersPerSecondToKilometersPerHour(item['wind_speed']));
                seriesWind.push({
                    x: item['timestamp'],
                    y: windSpeed,
                    ...windPointOptions(windSpeed, item['wind_direction']),
                });

                if (typeof item['precipitation'] === 'number') {
                    precipitationTotals.push([item['timestamp'], roundPrecipitation(item['precipitation'])]);
                }
            }
            catch {
                console.error("Skipping invalid data: ", item);
            }
        }
        seriesTemperature.sort((a, b) => a[0].localeCompare(b[0]));
        seriesDewpoint.sort((a, b) => a[0].localeCompare(b[0]));
        seriesHumidity.sort((a, b) => a[0].localeCompare(b[0]));
        seriesPressure.sort((a, b) => a[0].localeCompare(b[0]));
        seriesWind.sort((a, b) => a.x.localeCompare(b.x));
        precipitationTotals.sort((a, b) => a[0].localeCompare(b[0]));
        const seriesPrecipitation = precipitationDeltas(precipitationTotals);
        // console.log(seriesTemperature);
        // console.log(seriesDewpoint);
        // console.log(seriesHumidity);
        // console.log(seriesPressure);
        // console.log(seriesWind);

        const chartOptions = {
            chart: {
                type: 'spline',
                zooming: {
                    type: 'x'
                },
                style: {
                    fontFamily: 'B612',
                },
            },
            time: {
                timezone: import.meta.env.VITE_LOCATION_TIMEZONE,
            },
            accessibility: {
                enabled: false,
            },
            legend: {
                enabled: false,
            },
            xAxis: {
                type: 'datetime',
                dateTimeLabelFormats: {
                    // TODO
                    //month: '%e. %b',
                    //year: '%b'
                },
                gridLineWidth: 1,
                showEmpty: true,
                minPadding: 0,
                maxPadding: 0,
                // 1 minute ticks
                tickInterval: 60*1000,
                title: false,
            },
            plotOptions: {
                series: {
                    marker: {
                        enabled: false,
                        radius: 4,
                        //lineColor: '#666666',
                        lineWidth: 1
                    },
                    dataGrouping: {
                        enabled: true,
                        groupPixelWidth: 5,
                    },
                    gapSize: 100,
                    gapUnit: 'relative',
                    label: {
                        connectorAllowed: false
                    },
                }
            },
            credits: {
                enabled: false
            },
            tooltip: {
                enabled: true,
                shared: true,
                valueSuffix: ' °C',
                valueDecimals: 1,
            },
            responsive: {
                rules: [{
                    condition: {
                        maxWidth: 500
                    },
                }]
            }
        };

        this.createTemperatureChart(chartOptions, seriesTemperature, seriesDewpoint);
        this.createHumidityChart(chartOptions, seriesHumidity);
        this.createPressureChart(chartOptions, seriesPressure);
        this.createWindChart(chartOptions, seriesWind);
        this.createPrecipitationChart(chartOptions, seriesPrecipitation);
    },

    createTemperatureChart: function(chartOptions, seriesTemperature, seriesDewpoint) {
        Highcharts.chart('chart-temperature', {
            ...chartOptions,
            title: {
                text: 'Temperatura (°C)',
            },
            yAxis: {
                gridLineWidth: 1,
                showEmpty: true,
                tickInterval: 5,
                minPadding: 0,
                maxPadding: 0,
                title: false,
            },
            series: [{
                name: 'Temperatura',
                marker: {
                    symbol: 'circle'
                },
                data: seriesTemperature,
                color: '#2d87ff',
            }, {
                name: 'Punto di rugiada',
                marker: {
                    symbol: 'circle'
                },
                data: seriesDewpoint,
                color: '#f53e3e',
            }],
        });
    },

    createHumidityChart: function(chartOptions, seriesHumidity) {
        Highcharts.chart('chart-humidity', {
            ...chartOptions,
            title: {
                text: 'Umidità (%)',
            },
            yAxis: {
                gridLineWidth: 1,
                showEmpty: true,
                tickInterval: 5,
                minPadding: 0,
                maxPadding: 0,
                title: false,
            },
            tooltip: {
                enabled: true,
                valueSuffix: '%',
                shared: true,
                valueDecimals: 0,
            },
            series: [{
                name: 'Umidità',
                marker: {
                    symbol: 'circle'
                },
                data: seriesHumidity,
            }],
        });
    },

    createPressureChart: function(chartOptions, seriesPressure) {
        Highcharts.chart('chart-pressure', {
            ...chartOptions,
            title: {
                text: 'Pressione (mbar)',
            },
            yAxis: {
                gridLineWidth: 1,
                showEmpty: true,
                tickInterval: 5,
                minPadding: 0,
                maxPadding: 0,
                title: false,
            },
            tooltip: {
                enabled: true,
                valueSuffix: ' mbar',
                shared: true,
                valueDecimals: 0,
            },
            series: [{
                name: 'Pressione',
                marker: {
                    symbol: 'circle'
                },
                data: seriesPressure,
            }],
        });
    },

    createWindChart: function(chartOptions, seriesWind) {
        Highcharts.chart('chart-wind', {
            ...chartOptions,
            chart: {
                type: 'scatter',
                zooming: {
                    type: 'x'
                },
                style: {
                    fontFamily: 'B612',
                },
                events: {
                    render: function() {
                        this.series[0].points.forEach(function(point) {
                            if (point.graphic) {
                                const rotation = point.marker.direction;

                                // this code works only for image markers:
                                // https://github.com/highcharts/highcharts/issues/12219#issuecomment-543092054
                                // for a path we need to use the bounding box method

                                const graphic = point.graphic.element;
                                const bbox = graphic.getBBox();
                                const centerX = bbox.x + bbox.width / 2;
                                const centerY = bbox.y + bbox.height / 2;

                                graphic.setAttribute('transform', `rotate(${rotation}, ${centerX}, ${centerY})`);
                            }
                        });
                    },
                },
            },
            title: {
                text: 'Vento (km/h)',
            },
            yAxis: {
                gridLineWidth: 1,
                showEmpty: true,
                tickInterval: 5,
                minPadding: 0,
                maxPadding: 0,
                min: 0,
                softMax: 30,
                title: false,
            },
            tooltip: {
                enabled: true,
                shared: true,
                // scatter series default to the series name as the tooltip
                // header, so restore the standard one used by the other charts
                headerFormat: '<span style="font-size: 0.8em">{ucfirst point.key}</span><br/>',
                pointFormatter: function() {
                    let windMinimal = this.y >= minimalWindSpeed;
                    return 'Velocità: <b>' + roundWindSpeed(this.y) + ' km/h</b><br/>' +
                        'Direzione: <b>' + (windMinimal ? this.direction + '°' : '--') + '</b><br/>';
                }
            },
            series: [{
                name: 'Vento',
                marker: {
                    enabled: true,
                    enabledThreshold: 50,
                    // symbol and radius are per-point, inside the series data
                },
                // the default 'xy' would capture scrolling gestures
                findNearestPointBy: 'x',
                dataGrouping: {
                    enabled: true,
                    groupAll: true,
                    groupPixelWidth: 15,
                    approximation: windApproximation,
                },
                data: seriesWind,
            }],
        });
    },

    createPrecipitationChart: function(chartOptions, seriesPrecipitation) {
        Highcharts.chart('chart-precipitation', {
            ...chartOptions,
            chart: {
                ...chartOptions.chart,
                type: 'column',
            },
            title: {
                text: 'Pioggia (mm)',
            },
            yAxis: {
                gridLineWidth: 1,
                showEmpty: true,
                min: 0,
                softMax: 1,
                minPadding: 0,
                maxPadding: 0,
                title: false,
            },
            plotOptions: {
                ...chartOptions.plotOptions,
                series: {
                    ...chartOptions.plotOptions.series,
                    dataGrouping: {
                        enabled: true,
                        approximation: 'sum',
                        groupPixelWidth: 24,
                        units: [
                            ['minute', [10, 30]],
                            ['hour', [1, 3, 6]],
                            ['day', [1]],
                        ],
                    },
                },
                column: {
                    borderWidth: 0,
                    borderRadius: 2,
                    groupPadding: 0,
                    pointPadding: 0.05,
                    crisp: false,
                },
            },
            tooltip: {
                enabled: true,
                valueSuffix: ' mm',
                shared: true,
                valueDecimals: 1,
            },
            series: [{
                name: 'Pioggia',
                data: seriesPrecipitation,
            }],
        });
    },

    /**
     * Updates some information in the page with the given METAR data.
     */
    updateWithMetarData: function(data) {
        if (data === undefined || data === null) {
            this.noConditionAvailable();
        }
        else if (data.hasOwnProperty('cover')) {
            const cloudCoverage = cloudCover[data.cover];
            if (cloudCoverage !== undefined) {
                document.querySelector('#clouds').innerHTML = cloudCoverage.toString();
            }

            if (data.cover === 'CAVOK') {
                // special condition that includes visibility of 10+ km
                document.querySelector('#visibility').innerHTML = '10';
            }
            else if (data.hasOwnProperty('visib')) {
                let visibKm = milesToKilometers(parseFloat(data.visib));
                document.querySelector('#visibility').innerHTML =
                    visibKm < 1 ? '< 1' : Math.round(visibKm);
            }
        }
    },

    updateCondition: function (weather_list, metar) {
        if (!weather_list) {
            // no data available, just hide the condition
            this.noConditionAvailable();
            return;
        }

        // -- weather condition --

        // item are in reversed temporal order, so the first one is the more recent
        const weather = weather_list[0];

        const precipitation = computePrecipitation(weather_list);
        console.log('precipitation: ' + precipitation);

        let descriptionText = '';
        let descriptionIcon;

        if (precipitation > 0) {
            // almost totally random precipitation intensity values :)

            if (precipitation < 0.5) {
                descriptionText = 'Pioggia debole';
                descriptionIcon = 'drizzle';
            }
            else if (precipitation >= 0.5 && precipitation <= 4) {
                descriptionText = 'Pioggia moderata';
                descriptionIcon = 'rain';
            }
            else if (precipitation > 4 && precipitation <= 10) {
                descriptionText = 'Pioggia forte';
                descriptionIcon = 'overcast-rain';
            }
            else if (precipitation > 10) {
                descriptionText = 'Rovescio';
                descriptionIcon = 'extreme-rain';
            }
        }
        else if (isPossibleFog(weather)) {
            // possible fog
            let fog = false;
            if (metar && metar.hasOwnProperty('visib')) {
                let visibKm = milesToKilometers(parseFloat(metar.visib));
                if (visibKm < 2) {
                    // certain fog
                    fog = true;
                }
            }

            let fogIcon;
            if (fog) {
                descriptionText = 'Nebbia';
                fogIcon = 'mist';
            }
            else {
                descriptionText = 'Probabile nebbia';
                fogIcon = sunTimesManager.isNight() ? 'fog-night' : 'fog-day';
            }

            descriptionIcon = fogIcon;
        }
        else {
            // no fog and no rain, use cloud cover from METAR if available
            if (metar && metar.hasOwnProperty('cover')) {
                const cloudCoverage = cloudCover[metar.cover];
                const cloudIcon = cloudCoverageIcon[cloudCoverage];
                if (cloudIcon !== undefined) {
                    descriptionIcon = sunTimesManager.isNight() ? cloudIcon.night : cloudIcon.day;
                }

                descriptionText = cloudCoverageText[cloudCoverage];
            }

        }

        document.querySelector('#description-temp').innerHTML = descriptionText;

        if (descriptionIcon) {
            document.querySelector('#condition-icon').src = getWeatherIcon(descriptionIcon);
            document.querySelector('#condition-icon').title = descriptionText;
            // FIXME workaround to show the condition icon again, but we should fix the actual workflow instead
            document.querySelector('#condition-icon').classList.remove('d-none');
        }
        else {
            this.noConditionAvailable();
        }

        // -- flight condition --

        let conditionText;
        let conditionIcon;

        if (precipitation > 0) {
            conditionText = `Pioggia (${precipitation} mm/h)`;
            conditionIcon = 'fa-solid fa-cloud-rain';
        }
        else if (isLowVisibility(metar) || isPossibleFog(weather)) {
            conditionText = 'Scarsa visibilità';
            conditionIcon = 'fa-solid fa-eye-low-vision';
        }
        else if (isStrongWind(weather)) {
            conditionText = 'Vento forte';
            conditionIcon = 'fa-solid fa-wind';
        }
        else {
            conditionText = 'Buone condizioni';
            conditionIcon = 'fa-solid fa-circle-check';
        }

        if (conditionText && conditionIcon) {
            // '<i class="fa-solid fa-circle-check"></i> Condizioni ideali'
            document.querySelector('#condition-msg').innerHTML =
                `<i class="${conditionIcon}"></i> ${conditionText}`;
        }
    },

    showDataError: function(message = null) {
        this.todayWarning.classList.remove('d-none');
        if (message) {
            // TODO display it somewhere
        }
    },

    noConditionAvailable: function() {
        document.querySelector('#condition-icon').classList.add('d-none');
    },

    /**
     * Returns true if the given METAR data is valid for use.
     */
    isValidMetar: function(metar, weather_list) {
        // very basic validation
        if (!metar || !weather_list || weather_list.length < 1) {
            return false;
        }

        let metar_ts = new Date(metar['receiptTime']);
        let weather_ts = new Date(weather_list[0]['timestamp']);

        // we can use the METAR if is no more than 1 hour of difference from our latest weather data
        const diffMinutes = Math.abs(weather_ts.getTime() - metar_ts.getTime()) / 60000;
        return (diffMinutes < 60);
    },

    roundTemperature,
    roundHumidity,
    roundPressure,
    roundWindSpeed,
    roundPrecipitation,
};
